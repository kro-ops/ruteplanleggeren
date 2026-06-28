module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (!process.env.GOOGLE_MAPS_API_KEY) {
    return res.status(500).json({ error: 'Google Maps API-nøkkel mangler' });
  }

  res.status(200).json({ googleMapsApiKey: process.env.GOOGLE_MAPS_API_KEY });
};
