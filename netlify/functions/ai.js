// Серверная функция Netlify: сайт отправляет запрос сюда, функция передаёт его AI и возвращает JSON.
// Ключи хранятся в настройках Netlify (GROQ_API_KEY, GEMINI_API_KEY), посетители их не видят.
//
// Порядок:
//  1) Groq (если задан GROQ_API_KEY) — очень быстрый; перебираем модели, пока одна не ответит.
//  2) Google Gemini (если задан GEMINI_API_KEY) — запасной вариант на оставшееся время.
// На бесплатном Netlify функция живёт максимум 10 секунд, поэтому всё укладываем в ~9 секунд.
// Любой ответ проверяется: если JSON «битый», пробуем следующую модель.

const json = (statusCode, obj) => ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
const BUDGET_MS = 9000;

function cleanJSON(text) {
  const s = String(text || '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  try { return JSON.stringify(JSON.parse(s.slice(a, b + 1))); } catch (e) { return null; }
}

async function post(url, headers, body, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), Math.max(timeoutMs, 500));
  try {
    const r = await fetch(url, { method: 'POST', signal: ctrl.signal, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    return { r, data };
  } finally { clearTimeout(t); }
}

// ---------- Groq ----------
const GROQ_MODELS = ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'openai/gpt-oss-20b', 'llama-3.1-8b-instant'];
async function tryGroq(key, prompt, deadline, errs) {
  const models = [...new Set([process.env.GROQ_MODEL, ...GROQ_MODELS].filter(Boolean))];
  for (const model of models) {
    const left = deadline - Date.now();
    if (left < 1200) break;
    const body = { model, messages: [{ role: 'user', content: prompt }], temperature: 0.4, max_tokens: 4096 };
    if (/gpt-oss/.test(model)) body.reasoning_effort = 'low';
    else body.response_format = { type: 'json_object' };
    try {
      const { r, data } = await post('https://api.groq.com/openai/v1/chat/completions', { Authorization: 'Bearer ' + key }, body, left);
      if (r.ok) {
        const good = cleanJSON(data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content);
        if (good) return { text: good, model: 'groq:' + model };
        errs.push('Groq ' + model + ': неправильный JSON');
        continue;
      }
      const msg = (data.error && data.error.message) || ('ошибка ' + r.status);
      errs.push('Groq ' + model + ': ' + msg);
      if (r.status === 401) break; // неверный ключ — другие модели не помогут
    } catch (e) {
      errs.push('Groq ' + model + ': ' + (e && e.name === 'AbortError' ? 'не успел ответить' : String((e && e.message) || e)));
    }
  }
  return null;
}

// ---------- Gemini ----------
const GEMINI_MODELS = ['gemini-2.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-2.0-flash', 'gemini-2.5-flash', 'gemini-flash-latest'];
async function tryGemini(key, prompt, deadline, errs) {
  const models = [...new Set([process.env.GEMINI_MODEL, ...GEMINI_MODELS].filter(Boolean))];
  for (const model of models) {
    const left = deadline - Date.now();
    if (left < 1500) break;
    const generationConfig = { responseMimeType: 'application/json', temperature: 0.4, maxOutputTokens: 4096 };
    if (/2\.5/.test(model)) generationConfig.thinkingConfig = { thinkingBudget: 0 };
    try {
      const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
      const { r, data } = await post(url, { 'x-goog-api-key': key }, { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig }, left);
      if (r.ok) {
        const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
        const good = cleanJSON(parts.filter(p => !p.thought).map(p => p.text || '').join(''));
        if (good) return { text: good, model: 'gemini:' + model };
        errs.push('Gemini ' + model + ': неправильный JSON');
        continue;
      }
      errs.push('Gemini ' + model + ': ' + ((data.error && data.error.message) || ('ошибка ' + r.status)));
      if (r.status === 400 || r.status === 401 || r.status === 403) break;
    } catch (e) {
      errs.push('Gemini ' + model + ': ' + (e && e.name === 'AbortError' ? 'не успел ответить' : String((e && e.message) || e)));
      if (e && e.name === 'AbortError') break;
    }
  }
  return null;
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Только POST-запросы' });
  const groqKey = process.env.GROQ_API_KEY, geminiKey = process.env.GEMINI_API_KEY;
  if (!groqKey && !geminiKey) return json(500, { error: 'В Netlify не задан ни GROQ_API_KEY, ни GEMINI_API_KEY', code: 'no_key' });

  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch (e) {}
  const prompt = String(body.prompt || '').slice(0, 20000);
  if (!prompt) return json(400, { error: 'Пустой запрос' });

  const start = Date.now(), errs = [];
  let res = null;
  if (groqKey) res = await tryGroq(groqKey, prompt, start + (geminiKey ? 6000 : BUDGET_MS), errs);
  if (!res && geminiKey) res = await tryGemini(geminiKey, prompt, start + BUDGET_MS, errs);
  if (res) return json(200, res);

  const all = errs.join(' | ');
  const busy = /high demand|overloaded|quota|rate|limit|429|503/i.test(all);
  const slow = /не успел/.test(all);
  return json(busy ? 429 : slow ? 504 : 502, { error: all || 'AI недоступен', code: busy ? 'rate_limited' : slow ? 'timeout' : 'api_error' });
};
