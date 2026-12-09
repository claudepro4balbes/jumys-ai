// Netlify-версия серверной функции: сайт отправляет запрос сюда, функция передаёт его в Google Gemini.
// Ключ хранится в настройках Netlify (переменная GEMINI_API_KEY), посетители его не видят.
// На бесплатном Netlify функция живёт максимум 10 секунд, поэтому:
//  - сначала берём быстрые модели и выключаем у них «долгое размышление»;
//  - если модель перегружена (503) или лимит исчерпан (429), пробуем следующую, пока есть время.
const json = (statusCode, obj) => ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
const BUDGET_MS = 9000;

// Достаём JSON из ответа модели и проверяем, что он правильный. Неправильный — null.
function cleanJSON(text) {
  const s = String(text || '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  try { return JSON.stringify(JSON.parse(s.slice(a, b + 1))); } catch (e) { return null; }
}

// Запасной AI: Groq (бесплатный ключ на console.groq.com). Используется, только если задан GROQ_API_KEY
// и все модели Gemini отказали.
async function callGroq(key, prompt, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: prompt }],
        response_format: { type: 'json_object' }, temperature: 0.4, max_tokens: 4096
      })
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((data.error && data.error.message) || ('Ошибка Groq ' + r.status));
    return (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
  } finally { clearTimeout(t); }
}

async function callModel(model, key, prompt, timeoutMs) {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
  const isGemma = /^gemma/.test(model); // Gemma не поддерживает JSON-режим — сайт сам вырежет JSON из текста
  const generationConfig = isGemma ? { temperature: 0.4, maxOutputTokens: 4096 } : { responseMimeType: 'application/json', temperature: 0.4, maxOutputTokens: 4096 };
  if (/2\.5/.test(model)) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig })
    });
    const data = await r.json().catch(() => ({}));
    return { r, data };
  } finally { clearTimeout(t); }
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Только POST-запросы' });
  const key = process.env.GEMINI_API_KEY;
  if (!key) return json(500, { error: 'В Netlify не задан GEMINI_API_KEY', code: 'no_key' });

  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch (e) {}
  const prompt = String(body.prompt || '').slice(0, 20000);
  if (!prompt) return json(400, { error: 'Пустой запрос' });

  const models = [...new Set([process.env.GEMINI_MODEL, 'gemini-2.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-2.0-flash', 'gemini-2.0-flash-lite', 'gemini-2.5-flash', 'gemini-flash-latest', 'gemma-3-27b-it'].filter(Boolean))];
  const groqKey = process.env.GROQ_API_KEY;
  const geminiBudget = groqKey ? 5000 : BUDGET_MS; // оставляем время на запасной Groq
  const started = Date.now();
  let lastErr = 'Gemini недоступен', code = 'api_error', status = 502;

  for (const model of models) {
    const left = geminiBudget - (Date.now() - started);
    if (left < 1500) break;
    try {
      const { r, data } = await callModel(model, key, prompt, left);
      if (r.ok) {
        const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
        const text = parts.filter(p => !p.thought).map(p => p.text || '').join('');
        const good = cleanJSON(text);
        if (good) return json(200, { text: good, model });
        lastErr = 'Модель ' + model + ' прислала неправильный JSON';
        continue;
      }
      lastErr = (data.error && data.error.message) || ('Ошибка Gemini ' + r.status);
      if (r.status === 400 || r.status === 401 || r.status === 403) { status = r.status === 400 ? 400 : 502; break; }
      if (r.status === 429 || r.status === 503) { code = 'rate_limited'; status = 429; }
    } catch (e) {
      if (e && e.name === 'AbortError') { lastErr = 'AI не успел ответить за 10 секунд'; code = 'timeout'; status = 504; break; }
      lastErr = String((e && e.message) || e);
    }
  }
  if (groqKey && status !== 400) {
    const left = BUDGET_MS - (Date.now() - started);
    try {
      const text = await callGroq(groqKey, prompt, Math.max(left, 2500));
      const good = cleanJSON(text);
      if (good) return json(200, { text: good, model: 'groq' });
      lastErr += ' | Groq: неправильный JSON';
    } catch (e) {
      lastErr = 'Gemini: ' + lastErr + ' | Groq: ' + ((e && e.name === 'AbortError') ? 'не успел ответить' : String((e && e.message) || e));
    }
  }
  return json(status, { error: lastErr, code });
};
