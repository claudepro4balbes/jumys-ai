// Netlify-версия серверной функции: сайт отправляет запрос сюда, функция передаёт его в Google Gemini.
// Ключ хранится в настройках Netlify (переменная GEMINI_API_KEY), посетители его не видят.
const json = (statusCode, obj) => ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Только POST-запросы' });
  const key = process.env.GEMINI_API_KEY;
  if (!key) return json(500, { error: 'В Netlify не задан GEMINI_API_KEY', code: 'no_key' });

  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch (e) {}
  const prompt = String(body.prompt || '').slice(0, 20000);
  if (!prompt) return json(400, { error: 'Пустой запрос' });

  const model = process.env.GEMINI_MODEL || 'gemini-flash-latest';
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.4 }
      })
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const limited = r.status === 429;
      return json(limited ? 429 : 502, { error: (data.error && data.error.message) || ('Ошибка Gemini ' + r.status), code: limited ? 'rate_limited' : 'api_error' });
    }
    const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
    return json(200, { text: parts.map(p => p.text || '').join('') });
  } catch (e) {
    return json(502, { error: String((e && e.message) || e), code: 'api_error' });
  }
};
