import { loadActiveContext } from '../bin/lib/context.mjs';
import { missionAuthHeaders } from '../bin/lib/workspace.mjs';
import axios from 'axios';
process.env.API_KEY = loadActiveContext('https://api.aivin.vn').api_key;
const r = await axios.get(`http://localhost:5510/automation/external/${process.argv[2]}`, { ...missionAuthHeaders() }).catch(e=>{console.log(e.response?.status,JSON.stringify(e.response?.data)?.slice(0,300)||e.message);process.exit(1)});
const d=r.data?.data??r.data; console.log(JSON.stringify({tests:d.external?.tests,status:d.status,keys:Object.keys(d)},null,1).slice(0,1500));
