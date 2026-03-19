// ══════════════════════════════════════════════════
//  Memoriare — Backend Server
//  Node.js + Express
//  Rotas: POST /api/generate  |  GET /api/music-status/:taskId
// ══════════════════════════════════════════════════

const express    = require('express');
const cors       = require('cors');
const fetch      = (...a) => import('node-fetch').then(({default: f}) => f(...a));
require('dotenv').config();

const app  = express();
const PORT = process.env.PORT || 3001;

// ── Middlewares ──────────────────────────────────
app.use(cors({ origin: '*' })); // Em produção: troque '*' pelo domínio do seu frontend
app.use(express.json());

// ── Health check ─────────────────────────────────
app.get('/', (_, res) => res.json({ status: 'Memoriare backend online ✦' }));

// ══════════════════════════════════════════════════
//  POST /api/generate
//  Recebe: { para, ocasiao, historia, estilo, formats }
//  Retorna: { musica, livro, carta, taskId }
//    - musica/livro/carta vêm do Claude
//    - taskId vem do kie.ai (geração da música começa em background)
// ══════════════════════════════════════════════════
app.post('/api/generate', async (req, res) => {
  const { para, ocasiao, historia, estilo, formats } = req.body;

  if (!para || !historia) {
    return res.status(400).json({ error: 'Campos obrigatórios: para, historia' });
  }

  try {
    // ── 1. Gerar conteúdo textual com Claude ──────
    const content = await generateWithClaude({ para, ocasiao, historia, estilo, formats });

    // ── 2. Iniciar geração de música no kie.ai ────
    let taskId = null;
    if (formats?.musica) {
      taskId = await startMusicGeneration({
        titulo:  content.musica?.titulo || `Canção para ${para}`,
        letra:   content.musica?.letra  || '',
        estilo,
      });
    }

    return res.json({ ...content, taskId });

  } catch (err) {
    console.error('[/api/generate]', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════
//  GET /api/music-status/:taskId
//  Faz polling no kie.ai e retorna audioUrl quando pronto
// ══════════════════════════════════════════════════
app.get('/api/music-status/:taskId', async (req, res) => {
  const { taskId } = req.params;
  try {
    const data = await checkMusicStatus(taskId);
    return res.json(data);
  } catch (err) {
    console.error('[/api/music-status]', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════
//  Função: Claude AI — gera texto (musica, livro, carta)
// ══════════════════════════════════════════════════
async function generateWithClaude({ para, ocasiao, historia, estilo, formats }) {
  const historiaShort = (historia || '').slice(0, 400);

  const prompt = `Crie um presente personalizado. Responda SOMENTE com JSON válido, sem markdown.

Para: "${para}" | Ocasião: "${ocasiao}" | Estilo musical: "${estilo}"
História: "${historiaShort}"

JSON exato (use \\n para separar parágrafos, sem quebras de linha reais):
{"musica":{"titulo":"titulo criativo","letra":"estrofe 1\\n\\nrefrao\\n\\nestrofe 2"},"livro":[{"capitulo":"Cap. 1","titulo":"titulo","emoji":"🌅","texto":"2 frases sobre o inicio"},{"capitulo":"Cap. 2","titulo":"titulo","emoji":"💫","texto":"2 frases sobre momentos"},{"capitulo":"Cap. 3","titulo":"titulo","emoji":"❤️","texto":"2 frases sobre o amor"},{"capitulo":"Cap. 4","titulo":"titulo","emoji":"🌟","texto":"2 frases sobre o futuro"}],"carta":{"saudacao":"saudacao carinhosa","texto":"paragrafo 1\\n\\nparagrafo 2\\n\\nparagrafo 3","assinatura":"assinatura"}}`;

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method:  'POST',
    headers: {
      'Content-Type':      'application/json',
      'x-api-key':         process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model:      'claude-sonnet-4-20250514',
      max_tokens: 2000,
      messages:   [{ role: 'user', content: prompt }],
    }),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Claude API error ${response.status}: ${err}`);
  }

  const data  = await response.json();
  const raw   = data.content?.find(b => b.type === 'text')?.text || '';
  const clean = raw.replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,'').trim();

  try {
    return JSON.parse(clean);
  } catch {
    const match = clean.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
    throw new Error('Resposta do Claude não é JSON válido');
  }
}

// ══════════════════════════════════════════════════
//  Função: kie.ai — inicia geração de música
//  Retorna taskId
// ══════════════════════════════════════════════════
async function startMusicGeneration({ titulo, letra, estilo }) {
  // Monta o prompt no formato que o Suno entende bem
  const sunoPrompt = `[${estilo}]\n${letra}`.slice(0, 1000);

  const response = await fetch('https://api.kie.ai/api/v1/generate', {
    method:  'POST',
    headers: {
      'Authorization': `Bearer ${process.env.KIE_API_KEY}`,
      'Content-Type':  'application/json',
    },
    body: JSON.stringify({
      prompt:       sunoPrompt,
      customMode:   true,
      instrumental: false,       // false = com voz cantada
      model:        'V4',
      style:        estilo,
      title:        titulo,
      negativeTags: 'Heavy Metal, Screaming, Distorted',
    }),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`kie.ai generate error ${response.status}: ${err}`);
  }

  const data = await response.json();

  if (data.code !== 200) {
    throw new Error(`kie.ai retornou erro: ${data.msg}`);
  }

  return data.data?.taskId || null;
}

// ══════════════════════════════════════════════════
//  Função: kie.ai — consulta status da tarefa
//  Retorna { status, audioUrl, duration }
// ══════════════════════════════════════════════════
async function checkMusicStatus(taskId) {
  const url = `https://api.kie.ai/api/v1/generate/record-info?taskId=${taskId}`;

  const response = await fetch(url, {
    headers: { 'Authorization': `Bearer ${process.env.KIE_API_KEY}` },
  });

  if (!response.ok) {
    throw new Error(`kie.ai status error ${response.status}`);
  }

  const data = await response.json();

  if (data.code !== 200) {
    throw new Error(`kie.ai retornou erro: ${data.msg}`);
  }

  const task     = data.data;
  const status   = task?.status; // 'PENDING' | 'TEXT' | 'FIRST' | 'SUCCESS' | 'FAILED'
  const sunoData = task?.response?.sunoData || [];

  // Pega o primeiro áudio disponível
  const audioUrl  = sunoData[0]?.audioUrl  || null;
  const imageUrl  = sunoData[0]?.imageUrl  || null;
  const duration  = sunoData[0]?.duration  || null;

  return { status, audioUrl, imageUrl, duration, taskId };
}

// ── Start ────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n✦ Memoriare backend rodando em http://localhost:${PORT}\n`);
});
