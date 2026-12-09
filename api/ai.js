// Серверная функция Vercel: принимает запрос от сайта и отправляет его в Google Gemini.
// API-ключ хранится только здесь (в настройках Vercel), поэтому пользователи сайта его не видят.

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Только POST-запросы' });
    return;
  }

  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    res.status(500).json({ error: 'В Vercel не задан GEMINI_API_KEY (Settings → Environment Variables)', code: 'no_key' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  const prompt = String((body && body.prompt) || '').slice(0, 20000);
  if (!prompt) {
    res.status(400).json({ error: 'Пустой запрос' });
    return;
  }

  // Модель можно поменять в Vercel переменной GEMINI_MODEL, не трогая код.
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
      res.status(limited ? 429 : 502).json({
        error: (data && data.error && data.error.message) || ('Ошибка Gemini ' + r.status),
        code: limited ? 'rate_limited' : 'api_error'
      });
      return;
    }

    const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
    const text = parts.map(p => p.text || '').join('');
    res.status(200).json({ text });
  } catch (e) {
    res.status(502).json({ error: String((e && e.message) || e), code: 'api_error' });
  }
};
