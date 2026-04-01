require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const OpenAI = require('openai');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 4000;
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function authMiddleware(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.business = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

// ─── Auth ───────────────────────────────────────────────────────────────────

app.post('/api/register', async (req, res) => {
  const { name, email, password, businessName, plan } = req.body;
  if (!email || !password || !businessName) return res.status(400).json({ error: 'Missing fields' });
  const validPlans = ['starter', 'growth', 'premium'];
  const selectedPlan = validPlans.includes(plan) ? plan : 'starter';
  try {
    const hash = await bcrypt.hash(password, 10);
    const id = uuidv4().slice(0, 12);
    const prompt = `You are a helpful AI assistant for ${businessName}. Be friendly, concise, and helpful. If you don't know something, offer to connect them with the team.`;
    db.prepare(`INSERT INTO businesses (id, name, owner_email, password_hash, plan, system_prompt) VALUES (?, ?, ?, ?, ?, ?)`).run(id, businessName, email, hash, selectedPlan, prompt);
    const token = jwt.sign({ id, name: businessName }, process.env.JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, businessId: id, businessName, plan: selectedPlan });
  } catch (err) {
    res.status(400).json({ error: 'Email already registered' });
  }
});

app.post('/api/login', async (req, res) => {
  const { email, password } = req.body;
  const biz = db.prepare(`SELECT * FROM businesses WHERE owner_email = ?`).get(email);
  if (!biz) return res.status(401).json({ error: 'Invalid credentials' });
  const valid = await bcrypt.compare(password, biz.password_hash);
  if (!valid) return res.status(401).json({ error: 'Invalid credentials' });
  const token = jwt.sign({ id: biz.id, name: biz.name }, process.env.JWT_SECRET, { expiresIn: '30d' });
  res.json({ token, businessId: biz.id, businessName: biz.name });
});

// ─── Dashboard API ───────────────────────────────────────────────────────────

app.get('/api/dashboard', authMiddleware, (req, res) => {
  const biz = db.prepare(`SELECT * FROM businesses WHERE id = ?`).get(req.business.id);
  const leads = db.prepare(`SELECT * FROM leads WHERE business_id = ? ORDER BY captured_at DESC LIMIT 50`).all(req.business.id);
  const convos = db.prepare(`SELECT COUNT(*) as total FROM conversations WHERE business_id = ?`).get(req.business.id);
  const recent = db.prepare(`SELECT * FROM conversations WHERE business_id = ? ORDER BY created_at DESC LIMIT 20`).all(req.business.id);
  res.json({ business: biz, leads, totalConversations: convos.total, recentConversations: recent });
});

app.put('/api/settings', authMiddleware, (req, res) => {
  const { system_prompt, primary_color, greeting } = req.body;
  db.prepare(`UPDATE businesses SET system_prompt=?, primary_color=?, greeting=? WHERE id=?`).run(system_prompt, primary_color, greeting, req.business.id);
  res.json({ saved: true });
});

// ─── Public widget endpoint ───────────────────────────────────────────────────

app.post('/api/widget/chat', async (req, res) => {
  const { businessId, message, history = [], leadName, leadEmail } = req.body;
  const biz = db.prepare(`SELECT * FROM businesses WHERE id = ?`).get(businessId);
  if (!biz) return res.status(404).json({ error: 'Business not found' });

  if (leadName || leadEmail) {
    db.prepare(`INSERT INTO leads (business_id, name, email) VALUES (?, ?, ?)`).run(businessId, leadName || null, leadEmail || null);
  }

  try {
    const messages = [
      { role: 'system', content: biz.system_prompt },
      ...history.slice(-6),
      { role: 'user', content: message }
    ];
    const completion = await openai.chat.completions.create({ model: 'gpt-4o-mini', messages, max_tokens: 200 });
    const reply = completion.choices[0].message.content;
    db.prepare(`INSERT INTO conversations (business_id, user_message, bot_reply) VALUES (?, ?, ?)`).run(businessId, message, reply);
    res.json({ reply });
  } catch (err) {
    res.status(500).json({ error: 'AI error', reply: "Sorry, I'm having trouble right now. Please try again shortly." });
  }
});

app.get('/api/widget/config/:businessId', (req, res) => {
  const biz = db.prepare(`SELECT id, name, primary_color, greeting FROM businesses WHERE id = ?`).get(req.params.businessId);
  if (!biz) return res.status(404).json({ error: 'Not found' });
  res.json(biz);
});

// ─── Embed snippet ───────────────────────────────────────────────────────────

app.get('/widget.js', (req, res) => {
  const { business } = req.query;
  const host = `http://localhost:${PORT}`;
  res.type('application/javascript');
  res.send(`(function(){const BACKEND="${host}";const BID="${business}";let history=[];let leadCaptured=${false};let open=false;
fetch(BACKEND+"/api/widget/config/"+BID).then(r=>r.json()).then(cfg=>{
const style=document.createElement("style");style.textContent=\`#alf-btn{position:fixed;bottom:22px;right:22px;width:58px;height:58px;border-radius:50%;background:\${cfg.primary_color};color:white;font-size:24px;border:none;cursor:pointer;box-shadow:0 4px 18px rgba(0,0,0,.3);z-index:9999;transition:all .3s}#alf-btn:hover{transform:scale(1.1)}#alf-box{position:fixed;bottom:92px;right:22px;width:340px;max-height:520px;background:white;border-radius:20px;box-shadow:0 12px 40px rgba(0,0,0,.18);display:none;flex-direction:column;z-index:9999;overflow:hidden;font-family:Arial,sans-serif;animation:alfUp .3s ease}@keyframes alfUp{from{opacity:0;transform:translateY(16px)}to{opacity:1;transform:translateY(0)}}#alf-header{background:\${cfg.primary_color};color:white;padding:14px 16px;font-weight:bold;font-size:15px}#alf-msgs{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:10px;max-height:280px;background:#fafafa}.alf-bot{max-width:82%;padding:10px 14px;border-radius:14px;font-size:13px;line-height:1.5;background:white;color:#1a1a1a;align-self:flex-start;border-bottom-left-radius:3px;box-shadow:0 1px 4px rgba(0,0,0,.07)}.alf-user{max-width:82%;padding:10px 14px;border-radius:14px;font-size:13px;line-height:1.5;background:\${cfg.primary_color};color:white;align-self:flex-end;border-bottom-right-radius:3px}.alf-typing{display:flex;gap:5px;align-items:center;padding:10px 14px}.alf-typing span{width:7px;height:7px;border-radius:50%;background:#aaa;animation:bounce 1.2s infinite}.alf-typing span:nth-child(2){animation-delay:.2s}.alf-typing span:nth-child(3){animation-delay:.4s}@keyframes bounce{0%,60%,100%{transform:translateY(0)}30%{transform:translateY(-6px)}}#alf-lead{padding:14px;display:flex;flex-direction:column;gap:10px;background:#fafafa}#alf-lead p{font-size:13px;color:#555;margin:0;text-align:center}#alf-lead input{border:1.5px solid #ddd;border-radius:10px;padding:9px 12px;font-size:13px;outline:none}#alf-lead input:focus{border-color:\${cfg.primary_color}}#alf-lead button{background:\${cfg.primary_color};color:white;border:none;border-radius:10px;padding:10px;font-size:13px;font-weight:bold;cursor:pointer}#alf-skip{background:none;border:none;color:#999;font-size:12px;cursor:pointer}#alf-chat{display:none;flex-direction:column;flex:1}#alf-row{display:flex;padding:10px;gap:8px;border-top:1px solid #eee;background:white}#alf-input{flex:1;border:1.5px solid #eee;border-radius:10px;padding:9px 12px;font-size:13px;outline:none}#alf-input:focus{border-color:\${cfg.primary_color}}#alf-send{background:\${cfg.primary_color};color:white;border:none;border-radius:10px;padding:9px 14px;cursor:pointer;font-size:16px}\`;
document.head.appendChild(style);
const btn=document.createElement("button");btn.id="alf-btn";btn.textContent="💬";document.body.appendChild(btn);
const box=document.createElement("div");box.id="alf-box";box.innerHTML=\`<div id="alf-header">✨ \${cfg.name}</div><div id="alf-lead"><p>👋 Quick intro before we chat!</p><input id="alf-n" placeholder="Your name"/><input id="alf-e" type="email" placeholder="Email (optional)"/><button id="alf-go">Start Chat →</button><button id="alf-skip">Skip for now</button></div><div id="alf-chat"><div id="alf-msgs"><div class="alf-bot">\${cfg.greeting}</div></div><div id="alf-row"><input id="alf-input" placeholder="Type a message..."/><button id="alf-send">➤</button></div></div>\`;
document.body.appendChild(box);
function switchChat(name,email){leadCaptured=true;if(name)fetch(BACKEND+"/api/widget/chat",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({businessId:BID,message:"[lead]",leadName:name,leadEmail:email})}).catch(()=>{});document.getElementById("alf-lead").style.display="none";const c=document.getElementById("alf-chat");c.style.display="flex";c.style.flexDirection="column";document.getElementById("alf-input").focus();}
document.getElementById("alf-go").onclick=()=>switchChat(document.getElementById("alf-n").value.trim(),document.getElementById("alf-e").value.trim());
document.getElementById("alf-skip").onclick=()=>switchChat("","");
async function send(){const inp=document.getElementById("alf-input");const msgs=document.getElementById("alf-msgs");const text=inp.value.trim();if(!text)return;inp.value="";const um=document.createElement("div");um.className="alf-user";um.textContent=text;msgs.appendChild(um);const t=document.createElement("div");t.className="alf-bot alf-typing";t.innerHTML="<span></span><span></span><span></span>";msgs.appendChild(t);msgs.scrollTop=msgs.scrollHeight;try{const r=await fetch(BACKEND+"/api/widget/chat",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({businessId:BID,message:text,history})});const d=await r.json();history.push({role:"user",content:text});history.push({role:"assistant",content:d.reply});t.className="alf-bot";t.textContent=d.reply;}catch{t.className="alf-bot";t.textContent="Sorry, I'm having trouble. Please try again!";}msgs.scrollTop=msgs.scrollHeight;}
document.getElementById("alf-send").onclick=send;document.getElementById("alf-input").addEventListener("keydown",e=>{if(e.key==="Enter")send();});
btn.onclick=()=>{open=!open;box.style.display=open?"flex":"none";if(open)box.style.flexDirection="column";btn.textContent=open?"✕":"💬";};});})();`);
});

// ─── Admin API ───────────────────────────────────────────────────────────────

app.get('/api/admin/stats', (req, res) => {
  const pass = req.headers['x-admin-password'];
  if (pass !== 'Batman2026') return res.status(401).json({ error: 'Unauthorized' });
  const businesses = db.prepare(`SELECT id, name, owner_email, plan, created_at FROM businesses ORDER BY created_at DESC`).all();
  const totalLeads = db.prepare(`SELECT COUNT(*) as c FROM leads`).get().c;
  const totalConvos = db.prepare(`SELECT COUNT(*) as c FROM conversations`).get().c;
  const planCounts = db.prepare(`SELECT plan, COUNT(*) as count FROM businesses GROUP BY plan`).all();
  res.json({ businesses, totalLeads, totalConvos, planCounts });
});

// ─── PayPal Webhook Stub ──────────────────────────────────────────────────────

app.post('/api/paypal/webhook', (req, res) => {
  // TODO: verify PayPal webhook signature and handle subscription events
  console.log('PayPal webhook received:', JSON.stringify(req.body));
  res.json({ received: true });
});

app.listen(PORT, () => console.log(`Widget SaaS running at http://localhost:${PORT}`));
