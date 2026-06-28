module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { address } = req.body || {};

  if (!address || !address.trim()) {
    return res.status(400).json({ error: 'Adresse er påkrevd' });
  }

  if (!process.env.ORS_API_KEY) {
    return res.status(500).json({ error: 'API-nøkkel mangler' });
  }

  const url = new URL('https://api.openrouteservice.org/geocode/search');
  url.searchParams.set('api_key', process.env.ORS_API_KEY);
  url.searchParams.set('text', address);
  url.searchParams.set('boundary.country', 'NOR');
  url.searchParams.set('size', '1');

  const response = await fetch(url);

  if (!response.ok) {
    const err = await response.text();
    return res.status(500).json({ error: 'Klarte ikke å slå opp adressen', details: err });
  }

  const data = await response.json();
  const feature = data.features && data.features[0];

  if (!feature) {
    return res.status(404).json({ error: 'Fant ikke adressen. Prøv en mer spesifikk adresse.' });
  }

  const [lng, lat] = feature.geometry.coordinates;
  res.status(200).json({ lat, lng, label: feature.properties.label });
};
