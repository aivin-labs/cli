import { loadActiveContext } from '../bin/lib/context.mjs';
import { missionAuthHeaders } from '../bin/lib/workspace.mjs';
import axios from 'axios';
import fs from 'node:fs';
process.env.API_KEY = loadActiveContext('https://api.aivin.vn').api_key;
const r = await axios.post(`http://localhost:5510/automation/external/${process.argv[2]}/test`, {revision:"47202d0f05e201f5",to:"https://www.facebook.com/groups/vibecoder.vietnam"}, { timeout: 900000, ...missionAuthHeaders() })
  .catch(e => { console.log(e.response?.status, JSON.stringify(e.response?.data)?.slice(0, 300) || e.message); process.exit(1); });
fs.writeFileSync(process.argv[3], JSON.stringify(r.data?.data ?? r.data, null, 1));
console.log('ok');
