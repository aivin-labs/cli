import { loadActiveContext } from '../bin/lib/context.mjs';
import { missionAuthHeaders } from '../bin/lib/workspace.mjs';
import axios from 'axios';
process.env.API_KEY = loadActiveContext('https://api.aivin.vn').api_key;
const ws='6b0e8ddeb16f7571db3e7196';
for (const p of [`web-accounts?workspace_id=${ws}`,`saved-sites?workspace_id=${ws}`,`accounts?workspace_id=${ws}`]) {
 const r = await axios.get(`http://localhost:5510/plugins/ai-browser/${p}`, { ...missionAuthHeaders() }).catch(e=>({data:{err:e.response?.status+' '+JSON.stringify(e.response?.data)?.slice(0,200)}}));
 const d=r.data?.data??r.data; console.log(p.split('?')[0], JSON.stringify(d,null,0).slice(0,1800));
}
