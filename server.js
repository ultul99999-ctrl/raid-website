// 公會出團排班表：Node 內建 http、無外部套件
// 有 DATABASE_URL（Neon Postgres）就存雲端資料表 raid_state，重新部署／重啟不清空；沒有就存本機 data.json（僅測試）
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || '');
if (!ADMIN_PASSWORD) console.log('警告：未設定管理員密碼（ADMIN_PASSWORD），總管理功能停用，無法開通公會');
const DATABASE_URL = process.env.DATABASE_URL || '';
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const RESEND_API_URL = process.env.RESEND_API_URL || 'https://api.resend.com/emails';
const NOTIFY_TO_EMAIL = process.env.NOTIFY_TO_EMAIL || '';
const SITE_URL = process.env.SITE_URL || 'https://raid-website.onrender.com';
if (!RESEND_API_KEY) console.log('提醒：未設定寄信金鑰（RESEND_API_KEY），不會寄通知信');
const DATA_FILE = path.join(__dirname, 'data.json');
const INDEX = path.join(__dirname, 'public', 'index.html');

const PWA_FILES = { '/manifest.webmanifest': 'application/manifest+json; charset=utf-8', '/sw.js': 'text/javascript; charset=utf-8', '/favicon.ico': 'image/x-icon', '/favicon-16.png': 'image/png', '/favicon-32.png': 'image/png', '/apple-touch-icon.png': 'image/png', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png', '/hero.webp': 'image/webp', '/flame-brand.png': 'image/png'};
function servePwa(req, res, pathname) {
const type = PWA_FILES[pathname];
if (!type || req.method!== 'GET') return false;
try {
const data = fs.readFileSync(path.join(__dirname, 'public', pathname.slice(1)));
res.writeHead(200, { 'Content-Type': type, 'Cache-Control': pathname === '/sw.js'? 'no-cache': 'public, max-age=86400'});
res.end(data);
} catch { res.writeHead(404); res.end('not found');}
return true;
}

let root = { companies: [], sessions: {}, adminSessions: {}, resetRequests: [], visits: { since: null, days: {}}, maintenanceUntil: null};
const id = () => crypto.randomBytes(8).toString('hex');
const CLASSES=['戰士','聖騎士','獵人','盜賊','牧師','死亡騎士','薩滿','法師','術士','武僧','德魯伊','惡魔獵手','喚能師'];
const ROLES=['坦克','治療','輸出'];
function normalize() {
if (!Array.isArray(root.companies)) root.companies = [];
if (!root.sessions || typeof root.sessions!== 'object') root.sessions = {};
if (!root.adminSessions || typeof root.adminSessions!== 'object') root.adminSessions = {};
if (!Array.isArray(root.resetRequests)) root.resetRequests = [];
if (!root.visits || typeof root.visits!== 'object') root.visits = { since: null, days: {}};
if (!root.visits.days || typeof root.visits.days!== 'object') root.visits.days = {};
root.companies.forEach(c => {
if (!c.status) c.status = 'pending';
if (!Array.isArray(c.users)) c.users = [];
if (!Array.isArray(c.members)) c.members = [];
if (!Array.isArray(c.raids)) c.raids = [];
if (!Array.isArray(c.signups)) c.signups = [];
if (typeof c.discordWebhook !== 'string') c.discordWebhook = '';
});
}
function loadFile() {
try { root = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));} catch { root = { companies: [], sessions: {}, adminSessions: {}, resetRequests: [], visits: { since: null, days: {}}};}
normalize();
}
async function neonQuery(query, params) {
const host = new URL(DATABASE_URL).hostname;
const apiHost = 'api.' + host.split('.').slice(1).join('.');
const r = await fetch(`https://${apiHost}/sql`, {
method: 'POST',
headers: { 'Content-Type': 'application/json', 'Neon-Connection-String': DATABASE_URL},
body: JSON.stringify({ query, params: params || []})
});
const d = await r.json().catch(() => ({}));
if (!r.ok) throw new Error('資料庫錯誤：' + (d.message || r.status));
return d.rows || [];
}
let saveTimer = null, saveWriting = false, savePending = false;
async function writeToDb() {
if (saveWriting) { savePending = true; return;}
saveWriting = true;
try {
await neonQuery(
`INSERT INTO raid_state (id, data, updated_at) VALUES (1, $1::jsonb, now())
ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
[JSON.stringify(root)]);
} catch (e) {
console.error('存入資料庫失敗，稍後重試：', e.message);
savePending = true;
setTimeout(() => { if (savePending) { savePending = false; writeToDb();}}, 5000);
} finally {
saveWriting = false;
if (savePending) { savePending = false; writeToDb();}
}
}
function save() {
try {
const tmp = DATA_FILE + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(root, null, 2));
fs.renameSync(tmp, DATA_FILE);
} catch {}
if (!DATABASE_URL) return;
clearTimeout(saveTimer);
saveTimer = setTimeout(writeToDb, 200);
}
async function initStorage() {
if (!DATABASE_URL) {
loadFile(); save();
console.log('儲存模式：本機檔案 data.json（未設定 DATABASE_URL，僅供測試）');
return;
}
let lastErr;
for (let i = 0; i < 5; i++) {
try {
await neonQuery('CREATE TABLE IF NOT EXISTS raid_state (id int PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())');
const rows = await neonQuery('SELECT data FROM raid_state WHERE id = 1');
if (rows.length && rows[0].data) { root = rows[0].data; normalize(); console.log('儲存模式：雲端資料庫，已載入既有資料');}
else { loadFile(); console.log('儲存模式：雲端資料庫，第一次建立');}
await writeToDb();
return;
} catch (e) {
lastErr = e;
console.error(`連接資料庫失敗（第 ${i + 1} 次）：`, e.message);
await new Promise(r => setTimeout(r, 2000 * (i + 1)));
}
}
console.error('無法連接資料庫，停止啟動以保護資料：', lastErr && lastErr.message);
process.exit(1);
}
function hashPw(pw, salt) { return crypto.scryptSync(pw, salt, 64).toString('hex');}
function setPw(u, pw) { u.salt = crypto.randomBytes(16).toString('hex'); u.passHash = hashPw(pw, u.salt);}
function checkPw(u, pw) {
if (!u.salt ||!u.passHash) return false;
const h = Buffer.from(hashPw(pw, u.salt), 'hex'), s = Buffer.from(u.passHash, 'hex');
return h.length === s.length && crypto.timingSafeEqual(h, s);
}
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/;
const normEmail = v => String(v || '').trim().toLowerCase();
// 一次性信箱網域（含其子網域）；live.com 是正常信箱，只有 email.live 才擋
const DISPOSABLE_EMAIL_DOMAINS = ['email.live', 'mailinator.com', 'yopmail.com', 'dispostable.com', 'getnada.com', 'maildrop.cc', 'sharklasers.com', 'fakeinbox.com', 'mohmal.com', 'inboxkitten.com', 'minuteinbox.com', 'emailondeck.com', 'spamgourmet.com', 'mytemp.email', 'tempmailo.com', 'discard.email', 'mailnesia.com', 'sogetthis.com', 'nada.email', '33mail.com'];
// 一次性信箱網域名稱（任何尾碼都擋，例如 tempmail.*、temp-mail.*，子網域也擋）
const DISPOSABLE_EMAIL_NAMES = ['tempmail', 'temp-mail', '10minutemail', 'guerrillamail', 'throwaway', 'trashmail', 'tempinbox', 'burnermail', 'tmpmail'];
function emailError(v) {
const email = normEmail(v);
if (!email || email.length > 254 || !EMAIL_RE.test(email)) return '請填正確的信箱';
const parts = email.split('@');
const local = parts[0], domain = parts[1];
if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return '請填正確的信箱';
const labels = domain.split('.');
if (DISPOSABLE_EMAIL_DOMAINS.some(d => domain === d || domain.endsWith('.' + d)) || labels.some(l => DISPOSABLE_EMAIL_NAMES.includes(l))) return '不接受一次性信箱，請用正常信箱註冊';
return '';
}
function sendJson(res, code, obj, headers) {
res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8'}, headers || {}));
res.end(JSON.stringify(obj));
}
function readBody(req) {
return new Promise(resolve => {
let b = ''; req.on('data', c => { b += c; if (b.length > 1e6) req.destroy();});
req.on('end', () => { try { resolve(JSON.parse(b || '{}'));} catch { resolve({});}});
});
}
function isAdminReq(req) {
if (!ADMIN_PASSWORD) return false;
const m = /(?:^|;\s*)asid=([a-f0-9]+)/.exec(req.headers.cookie || '');
return!!(m && root.adminSessions[m[1]]);
}
function checkAdminPw(pw) {
if (!ADMIN_PASSWORD) return false;
const a = crypto.createHash('sha256').update(String(pw || '')).digest();
const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
return crypto.timingSafeEqual(a, b);
}
function sessionInfo(req) {
const m = /(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie || '');
if (!m) return null;
const s = root.sessions[m[1]];
if (!s) return null;
const company = root.companies.find(c => c.id === s.companyId);
if (!company) return null;
const user = company.users.find(u => u.id === s.userId);
if (!user) return null;
return { company, user};
}
function startSession(res, company, user) {
const sid = crypto.randomBytes(24).toString('hex');
root.sessions[sid] = { companyId: company.id, userId: user.id}; save();
return { 'Set-Cookie': `sid=${sid}; HttpOnly; Path=/; Max-Age=${60 * 60 * 24 * 180}; SameSite=Lax`};
}
// 台灣時間
function taipeiNow() {
const d = new Date(Date.now() + 8 * 3600e3);
return { date: d.toISOString().slice(0, 10), time: d.toISOString().slice(11, 19), hm: d.toISOString().slice(11, 16)};
}
function taipeiDate(offsetDays) {
const d = new Date(Date.now() + 8 * 3600e3 + (offsetDays || 0) * 86400e3);
return d.toISOString().slice(0, 10);
}
function companyExpired(c) {
return c.status === 'active' &&!c.neverExpire && c.expiresAt && Date.parse(c.expiresAt) < Date.now();
}
function findCompanyByName(name) {
return root.companies.find(c => c.name.trim().toLowerCase() === String(name || '').trim().toLowerCase()) || null;
}
async function sendMail(to, subject, message) {
if (!RESEND_API_KEY ||!to) return { ok: false, error: '尚未設定寄信金鑰'};
try {
const r = await fetch(RESEND_API_URL, {
method: 'POST',
headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + RESEND_API_KEY},
body: JSON.stringify({ from: '公會出團排班表 <onboarding@resend.dev>', to: [to], subject, text: message}),
signal: AbortSignal.timeout(8000)
});
const d = await r.json().catch(() => ({}));
if (!r.ok) { console.error('寄信失敗：', r.status, String(d.message || '').slice(0, 200)); return { ok: false, error: String(d.message || '寄送失敗')};}
console.log('信件已寄出：', to);
return { ok: true};
} catch (e) { console.error('寄信失敗：', e.message); return { ok: false, error: e.message};}
}
function installText() {
return '\n'
+ 'iPhone：用 Safari 打開網站 → 點下方「分享」→「加入主畫面」→「新增」。\n'
+ 'Android：用 Chrome 打開網站 → 右上「⋮」→「安裝應用程式」或「加到主畫面」。\n'
+ '加入主畫面後點圖示就能直接看出團排班，不用再打網址。\n';
}
function ownerOf(c) { return c.users.find(u => u.role === 'owner') || null;}
function publicUser(u) {
return { id: u.id, account: u.account, name: u.name, email: u.email || '', role: u.role, status: u.status, mustChangePassword:!!u.mustChangePassword};
}
function mePayload(company, user) {
return {
company: { id: company.id, name: company.name, expiresAt: company.expiresAt || null, neverExpire: !!company.neverExpire, discordWebhook: company.discordWebhook || '' },
user: publicUser(user), today: taipeiNow(),
members: company.members, raids: company.raids, signups: company.signups,
classes: CLASSES, roles: ROLES
};
}


// Discord Webhook 通知（每公會自己填，存資料庫；伺服器轉送避免跨域）
function discordWebhookError(v) {
const url = String(v || '').trim();
if (!url) return '';
if (/^https:\/\/(discord\.com|discordapp\.com|canary\.discord\.com|ptb\.discord\.com)\/api\/webhooks\/\d+\/[\w-]+$/.test(url)) return '';
// 本機實測用：只有環境變數開啟時才允許本機假 Webhook，正式站不開
if (process.env.DISCORD_WEBHOOK_ALLOW_LOCAL === '1' && /^http:\/\/(127\.0\.0\.1|localhost):\d+\/[\w\/-]+$/.test(url)) return '';
return '這不是正確的 Discord Webhook 網址，請到 DC 伺服器設定→整合→Webhook 複製完整網址';
}
async function sendDiscord(company, text) {
const url = String(company.discordWebhook || '').trim();
if (!url) return { ok: false, error: '還沒設定 DC 通知，請先到「設置」填 Discord Webhook 網址' };
let content = String(text || '').trim();
if (!content) return { ok: false, error: '沒有要傳到 DC 的內容' };
// 每則 DC 通知最後都附可直接點開的網站網址；內容太長時先截正文，保留完整連結
const siteUrl = SITE_URL.replace(/\/+$/, '');
const footer = '\n\n👉 點這裡進公會出團排班表：' + siteUrl;
const body = content.slice(0, 2000 - footer.length);
content = body.includes(siteUrl) ? content.slice(0, 2000) : body.trimEnd() + footer;
try {
const r = await fetch(url, {
method: 'POST',
headers: { 'Content-Type': 'application/json' },
body: JSON.stringify({ content, username: '公會出團排班表' }),
signal: AbortSignal.timeout(8000)
});
if (r.status === 204 || r.ok) return { ok: true };
const d = await r.text().catch(() => '');
console.error('DC 通知失敗：', r.status, String(d).slice(0, 200));
if (r.status === 404) return { ok: false, error: '傳到 DC 失敗：Webhook 已失效或被刪掉，請到 DC 重新複製一個新的填進設置' };
if (r.status === 429) return { ok: false, error: '傳到 DC 失敗：傳太快被 DC 擋下，等一下再試' };
return { ok: false, error: '傳到 DC 失敗（DC 回應 ' + r.status + '），請確認 Webhook 網址與頻道還在' };
} catch (e) {
console.error('DC 通知失敗：', e.message);
return { ok: false, error: '傳到 DC 失敗：連不上 Discord，請稍後再試' };
}
}

const MAINTENANCE_HTML = '<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30"><title>目前維修中</title><link rel="icon" href="/favicon.ico?v=20261224-userflame2" sizes="any"></head><body style="margin:0;background:#0b0b10;color:#f2ead8;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center"><div><div style="font-size:64px">🔧</div><h1 style="color:#f5c542">目前維修中，請稍後</h1><p style="color:#a99f83">網站正在更新，幾分鐘後就會恢復。<br>這頁會自動重新整理，不用一直按。</p></div></body></html>';
function maintenanceKeyOk(req) {
const k = process.env.MAINTENANCE_KEY || '';
const given = String(req.headers['x-maintenance-key'] || '');
if (!k ||!given) return false;
const a = crypto.createHash('sha256').update(given).digest();
const b = crypto.createHash('sha256').update(k).digest();
return crypto.timingSafeEqual(a, b);
}
function maintenanceOn() { return!!(root.maintenanceUntil && Date.parse(root.maintenanceUntil) > Date.now());}
function recordVisit(req) {
const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
if (!ip) return;
const day = taipeiDate(0);
if (!root.visits.since) root.visits.since = day;
const hash = crypto.createHash('sha256').update(ip).digest('hex').slice(0, 16);
if (!Array.isArray(root.visits.days[day])) root.visits.days[day] = [];
if (!root.visits.days[day].includes(hash)) { root.visits.days[day].push(hash); save();}
}
function visitsSummary() {
const days = root.visits.days || {};
const count = d => Array.isArray(days[d])? days[d].length: 0;
let total = 0, week = 0;
Object.keys(days).forEach(d => { total += count(d);});
for (let i = 0; i < 7; i++) week += count(taipeiDate(-i));
return { total, today: count(taipeiDate(0)), yesterday: count(taipeiDate(-1)), week, since: root.visits.since || null};
}

const server = http.createServer(async (req, res) => {
const url = new URL(req.url, 'http://x');
const p = url.pathname;
try {
if (maintenanceOn() && p!== '/admin' &&!p.startsWith('/api/admin/')) {
if (p.startsWith('/api/')) return sendJson(res, 503, { error: '目前維修中，請稍後再試'});
res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
return res.end(MAINTENANCE_HTML);
}
if (servePwa(req, res, p)) return;
if ((p === '/' || p === '/index.html') && req.method === 'GET') recordVisit(req);
if (p === '/' || p === '/index.html' || p === '/admin') {
const headers = { 'Content-Type': 'text/html; charset=utf-8'};
if (p === '/admin') { headers['X-Robots-Tag'] = 'noindex, nofollow'; headers['Cache-Control'] = 'no-store';}
res.writeHead(200, headers);
return res.end(fs.readFileSync(INDEX));
}
if (p === '/api/companies' && req.method === 'GET') {
// 公開下拉選單用：只回已註冊公會名稱（含待開通），不回帳號、信箱等資料
return sendJson(res, 200, { companies: root.companies.map(c => c.name)});
}
// 公會註冊申請（會長）
if (p === '/api/register-company' && req.method === 'POST') {
const b = await readBody(req);
const companyName = String(b.companyName || '').trim();
const ownerName = String(b.ownerName || '').trim();
const account = String(b.account || '').trim(), pw = String(b.password || ''), pw2 = String(b.password2 || '');
const email = normEmail(b.email);
if (!companyName) return sendJson(res, 400, { error: '請填公會名稱'});
if (!ownerName) return sendJson(res, 400, { error: '請填會長角色名稱'});
const emailErr = emailError(email);
if (emailErr) return sendJson(res, 400, { error: emailErr});
if (!/^[A-Za-z0-9]+$/.test(account)) return sendJson(res, 400, { error: '帳號只能用英文或數字，不能用中文'});
if (pw.length < 6) return sendJson(res, 400, { error: '密碼至少 6 個字'});
if (pw!== pw2) return sendJson(res, 400, { error: '兩次密碼不一樣，請再確認'});
if (findCompanyByName(companyName)) return sendJson(res, 400, { error: '這個公會名稱已經有人用了，換一個或加分店名稱'});
const owner = { id: id(), account, name: ownerName, email, role: 'owner', status: 'active', mustChangePassword: false, createdAt: new Date().toISOString()};
setPw(owner, pw);
const company = {
id: id(), name: companyName, status: 'pending', neverExpire: false, expiresAt: null,
users: [owner], members: [], raids: [], signups: [], discordWebhook: '', createdAt: new Date().toISOString()
};
root.companies.push(company); save();
sendMail(email, '已收到你的公會註冊申請，請等開通',
'您好，感謝註冊「公會出團排班表」\n\n我們已經收到你的公會註冊申請了。\n公會：' + companyName + '\n帳號：' + account + '\n註冊信箱：' + email + '\n\n目前公會還在等開通，還不能登入。\n付款完成後請等賣家確認開通；開通後我們會再寄開通通知信到這個信箱，收到後用你申請的帳號密碼登入就可以。\n\n網站網址：' + SITE_URL + '\n');
if (NOTIFY_TO_EMAIL) sendMail(NOTIFY_TO_EMAIL, '有人申請註冊公會：' + companyName,
'有人送出公會註冊申請，正在等開通。確認他已付款後，到總管理後台按「開通公會」。\n\n公會：' + companyName + '\n會長角色名稱：' + ownerName + '\n帳號：' + account + '\n信箱：' + email + '\n時間：' + new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei'}) + '\n\n總管理後台：' + SITE_URL + '/admin');
return sendJson(res, 200, { ok: true, pending: true, message: '註冊申請已送出。我們已寄信到你的信箱，請等賣家開通；開通後用申請的帳號密碼直接登入就可以。'});
}
// 登入
if (p === '/api/login' && req.method === 'POST') {
const b = await readBody(req);
const company = findCompanyByName(b.companyName);
if (!company) return sendJson(res, 400, { error: '找不到這個公會，請確認公會名稱有沒有打錯'});
if (company.status === 'pending') return sendJson(res, 403, { error: '公會還在等開通，開通後才能登入。付款後請等賣家開通。'});
if (company.status === 'disabled') return sendJson(res, 403, { error: '公會已停用，資料還在。請聯絡賣家啟用。'});
if (companyExpired(company)) return sendJson(res, 403, { error: '公會使用期限已到期，資料還在。到期前請聯絡賣家延長。'});
const account = String(b.account || '').trim();
const user = company.users.find(u => u.account.toLowerCase() === account.toLowerCase());
if (!user ||!checkPw(user, String(b.password || ''))) return sendJson(res, 400, { error: '帳號或密碼不對，請再確認'});
if (user.status === 'pending') return sendJson(res, 403, { error: '你的帳號還在等會長審核，通過後才能登入。'});
const headers = startSession(res, company, user);
return sendJson(res, 200, { ok: true, data: mePayload(company, user)}, headers);
}
if (p === '/api/logout' && req.method === 'POST') {
const m = /(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie || '');
if (m) { delete root.sessions[m[1]]; save();}
return sendJson(res, 200, { ok: true}, { 'Set-Cookie': 'sid=; HttpOnly; Path=/; Max-Age=0'});
}
if (p === '/api/me' && req.method === 'GET') {
const s = sessionInfo(req);
if (!s) return sendJson(res, 401, { error: '請先登入'});
if (s.company.status!== 'active' || companyExpired(s.company)) return sendJson(res, 403, { error: '公會已停用或到期，資料還在。請聯絡賣家。'});
return sendJson(res, 200, { ok: true, data: mePayload(s.company, s.user)});
}
// 忘記密碼
if (p === '/api/forgot-password' && req.method === 'POST') {
const b = await readBody(req);
const company = findCompanyByName(b.companyName);
if (!company) return sendJson(res, 400, { error: '找不到這個公會，請確認公會名稱'});
const account = String(b.account || '').trim(), email = normEmail(b.email);
const user = company.users.find(u => u.account.toLowerCase() === account.toLowerCase());
if (!user) return sendJson(res, 400, { error: '找不到這個帳號，請檢查帳號有沒有打錯'});
if (!user.email || normEmail(user.email)!== email) return sendJson(res, 400, { error: '信箱跟註冊時填的不一樣，請填註冊時的那個信箱'});
root.resetRequests = root.resetRequests.filter(r =>!(r.companyId === company.id && r.userId === user.id && r.status === 'pending'));
root.resetRequests.push({ id: id(), companyId: company.id, userId: user.id, account: user.account, email: user.email, role: user.role, status: 'pending', createdAt: new Date().toISOString()});
save();
if (user.role === 'owner') {
if (NOTIFY_TO_EMAIL) sendMail(NOTIFY_TO_EMAIL, '會長忘記密碼申請重設：' + company.name,
'公會「' + company.name + '」會長（帳號 ' + user.account + '，信箱 ' + user.email + '）申請重設密碼。\n到總管理後台「密碼重設申請」核准，臨時密碼會寄到他的信箱。\n\n總管理後台：' + SITE_URL + '/admin');
} else {
const owner = ownerOf(company);
if (owner && owner.email) sendMail(owner.email, '成員忘記密碼申請重設：' + user.name,
'成員「' + user.name + '」（帳號 ' + user.account + '）申請重設密碼。\n請通知會長登入後核准，臨時密碼會寄到他的信箱。\n\n網站網址：' + SITE_URL + '\n');
}
return sendJson(res, 200, { ok: true, message: '重設申請已送出。核准後臨時密碼會寄到你的信箱 ' + user.email + '，沒看到先看垃圾信件。'});
}
// 修改密碼（獨立頁）
if (p === '/api/change-password' && req.method === 'POST') {
const s = sessionInfo(req);
if (!s) return sendJson(res, 401, { error: '請先登入'});
const b = await readBody(req);
if (!checkPw(s.user, String(b.current || ''))) return sendJson(res, 400, { error: '目前密碼不對'});
const pw = String(b.password || ''), pw2 = String(b.password2 || '');
if (pw.length < 6) return sendJson(res, 400, { error: '新密碼至少 6 個字'});
if (pw!== pw2) return sendJson(res, 400, { error: '兩次新密碼不一樣，請再確認'});
setPw(s.user, pw); s.user.mustChangePassword = false; save();
return sendJson(res, 200, { ok: true, message: '密碼已改好，下次登入用新密碼。', data: mePayload(s.company, s.user)});
}
// 會長功能（出團排班）
if (p.startsWith('/api/company/')) {
const s = sessionInfo(req);
if (!s) return sendJson(res, 401, { error: '請先登入' });
if (s.user.role !== 'owner') return sendJson(res, 403, { error: '只有會長能用這個功能' });
const b = await readBody(req);
const c = s.company;
const done = message => sendJson(res, 200, { ok: true, message, data: mePayload(c, s.user) });
const clampInt=(v,max)=>Math.min(max,Math.max(0,Math.floor(Number(v)||0)));
if (p === '/api/company/member-save') {
const name = String(b.name || '').trim();
if (!name) return sendJson(res, 400, { error: '請填成員角色名稱' });
const className = CLASSES.includes(b.className) ? b.className : '戰士';
const role = ROLES.includes(b.role) ? b.role : '輸出';
const itemLevel = clampInt(b.itemLevel, 9999);
let m = c.members.find(x => x.id === b.id);
if (m) Object.assign(m,{name,className,role,itemLevel});
else { m = { id: id(), name, className, role, itemLevel }; c.members.push(m); }
save(); return done('成員「' + name + '」已儲存（' + className + '／' + role + '／裝等 ' + itemLevel + '）。');
}
if (p === '/api/company/member-delete') {
const m = c.members.find(x => x.id === b.id);
if (!m) return sendJson(res, 400, { error: '找不到這個成員' });
c.members = c.members.filter(x => x.id !== m.id);
c.signups = c.signups.filter(x => x.memberId !== m.id);
save(); return done('已刪除成員「' + m.name + '」與他的報名紀錄。');
}
if (p === '/api/company/raid-save') {
const title = String(b.title || '').trim();
const boss = String(b.boss || '').trim();
const place = String(b.place || '').trim();
const datetime = String(b.datetime || '').trim();
if (!title) return sendJson(res, 400, { error: '請填團本名稱' });
if (!boss) return sendJson(res, 400, { error: '請填首領名稱' });
if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(datetime)) return sendJson(res, 400, { error: '請選集合日期時間' });
const needTank=clampInt(b.needTank,50), needHealer=clampInt(b.needHealer,50), needDps=clampInt(b.needDps,100);
let needTotal=clampInt(b.needTotal,200);
if (!needTotal) needTotal=needTank+needHealer+needDps;
if (!needTotal) return sendJson(res, 400, { error: '請填需要人數或各職責名額' });
const note=String(b.note||'').trim().slice(0,300);
let r = c.raids.find(x => x.id === b.id);
if (r) Object.assign(r,{title,boss,place,datetime,needTotal,needTank,needHealer,needDps,note});
else { r={id:id(),title,boss,place,datetime,needTotal,needTank,needHealer,needDps,note,createdAt:new Date().toISOString()}; c.raids.push(r); }
c.raids.sort((a,b2)=>String(a.datetime).localeCompare(String(b2.datetime)));
save(); return done('出團「' + title + '」已儲存，集合時間 ' + datetime.replace('T',' ') + '。');
}
if (p === '/api/company/raid-delete') {
const r = c.raids.find(x => x.id === b.id);
if (!r) return sendJson(res, 400, { error: '找不到這場出團' });
c.raids = c.raids.filter(x => x.id !== r.id);
c.signups = c.signups.filter(x => x.raidId !== r.id);
save(); return done('已刪除出團「' + r.title + '」與報名紀錄。');
}
if (p === '/api/company/signup') {
const raid=c.raids.find(x=>x.id===b.raidId);
if(!raid) return sendJson(res,400,{error:'找不到這場出團'});
const member=c.members.find(x=>x.id===b.memberId);
if(!member) return sendJson(res,400,{error:'找不到這個成員'});
const status=['join','leave','bench'].includes(b.status)?b.status:'join';
let su=c.signups.find(x=>x.raidId===raid.id&&x.memberId===member.id);
if(su){su.status=status; if(status!=='join')su.attendance='';}
else{su={id:id(),raidId:raid.id,memberId:member.id,status,attendance:''};c.signups.push(su);}
save();
const label=status==='join'?'參加':status==='leave'?'請假':'候補';
return done(member.name+' 已報名「'+label+'」：'+raid.title+'。');
}
if (p === '/api/company/signup-clear') {
c.signups=c.signups.filter(x=>!(x.raidId===b.raidId&&x.memberId===b.memberId));
save(); return done('報名已清除。');
}
if (p === '/api/company/attendance') {
const su=c.signups.find(x=>x.raidId===b.raidId&&x.memberId===b.memberId);
if(!su) return sendJson(res,400,{error:'這位成員還沒報名，先點參加再點名'});
const attendance=['present','absent',''].includes(b.attendance)?b.attendance:'';
su.attendance=attendance;
if(attendance) su.status='join';
save();
const member=c.members.find(x=>x.id===b.memberId);
return done('點名完成：'+(member?member.name:'成員')+' '+(attendance==='present'?'到場':attendance==='absent'?'缺席':'未點名')+'。');
}

if (p === '/api/company/discord-save') {
const webhook = String(b.webhook || '').trim();
const err = discordWebhookError(webhook);
if (err) return sendJson(res, 400, { error: err });
c.discordWebhook = webhook; save();
return done(webhook ? 'DC 通知已儲存，按「傳測試訊息到 DC」確認頻道收得到。' : 'DC 通知已清除，不會再傳到 DC。');
}
if (p === '/api/company/discord-test') {
const r = await sendDiscord(c, '🔥【公會出團排班表】DC 通知測試成功！\n公會：' + c.name + '\n之後建立出團、公告按「傳到 DC」，就會傳到這個頻道。');
if (!r.ok) return sendJson(res, 400, { error: r.error });
return done('測試訊息已傳到 DC，請到頻道確認有沒有收到。');
}
if (p === '/api/company/discord-send') {
let text = String(b.text || '').trim();
if (!text && b.raidId) {
const raid = c.raids.find(x => x.id === b.raidId);
if (!raid) return sendJson(res, 400, { error: '找不到這場出團' });
const sus = c.signups.filter(x => x.raidId === raid.id);
const join = sus.filter(x => x.status === 'join');
const names = st => sus.filter(x => x.status === st).map(x => { const m = c.members.find(y => y.id === x.memberId); return m ? m.name + '（' + m.className + '/' + m.role + '）' : ''; }).filter(Boolean).join('、') || '（尚無）';
text = '【公會出團公告】' + c.name + '\n團本：' + raid.title + '\n首領：' + raid.boss + '\n集合時間：' + String(raid.datetime).replace('T', ' ').slice(0, 16) + '\n'
+ (raid.place ? '集合地點：' + raid.place + '\n' : '')
+ '需要人數：' + raid.needTotal + ' 人（坦克 ' + raid.needTank + '／治療 ' + raid.needHealer + '／輸出 ' + raid.needDps + '）\n'
+ '已報名參加：' + join.length + ' 人，還缺 ' + Math.max(0, raid.needTotal - join.length) + ' 人\n'
+ '參加名單：' + names('join') + '\n請假：' + names('leave') + '\n候補：' + names('bench') + '\n'
+ (raid.note ? '備註：' + raid.note + '\n' : '')
+ '請準時集合，無法到場請提早請假。';
}
const r = await sendDiscord(c, text);
if (!r.ok) return sendJson(res, 400, { error: r.error });
return done('已傳到 DC，請到頻道確認。');
}
if (p === '/api/company/sample') {
if (c.members.length) return sendJson(res, 400, { error: '已經有成員了，不用載入範例' });
[['焰騎士','戰士','坦克',620],['聖光小牧','牧師','治療',615],['風語獵人','獵人','輸出',618],['暗影法師','法師','輸出',612],['守護聖騎','聖騎士','坦克',610],['治療薩滿','薩滿','治療',608]].forEach(a=>c.members.push({id:id(),name:a[0],className:a[1],role:a[2],itemLevel:a[3]}));
const d=new Date(Date.now()+8*3600e3+86400e3); const dt=d.toISOString().slice(0,10)+'T20:00';
const raid={id:id(),title:'範例團本：熔火王座',boss:'熔岩首領',place:'團本門口集合',datetime:dt,needTotal:20,needTank:2,needHealer:4,needDps:14,note:'請提早 15 分鐘上線，帶好藥水與食物。',createdAt:new Date().toISOString()};
c.raids.push(raid);
c.members.slice(0,4).forEach(m=>c.signups.push({id:id(),raidId:raid.id,memberId:m.id,status:'join',attendance:''}));
save(); return done('範例已載入：6 位成員與明晚 20:00 一場團本。');
}
return sendJson(res, 404, { error: '找不到這個功能' });
}
// 總管理後台
if (p === '/api/admin/login' && req.method === 'POST') {
const b = await readBody(req);
if (!checkAdminPw(b.password)) return sendJson(res, 400, { error: '管理員密碼不對'});
const asid = crypto.randomBytes(24).toString('hex');
root.adminSessions[asid] = true; save();
return sendJson(res, 200, { ok: true}, { 'Set-Cookie': `asid=${asid}; HttpOnly; Path=/; Max-Age=${60 * 60 * 24 * 30}; SameSite=Lax`});
}
if (p === '/api/admin/maintenance' && req.method === 'POST') {
if (!maintenanceKeyOk(req) &&!isAdminReq(req)) return sendJson(res, 403, { error: '請先登入'});
const b = await readBody(req);
root.maintenanceUntil = b.on? new Date(Date.now() + 15 * 60e3).toISOString(): null;
save();
return sendJson(res, 200, { ok: true, maintenance:!!b.on, message: b.on? '維修模式已開啟：訪客會看到「目前維修中，請稍後」，15 分鐘後自動關閉。': '維修模式已關閉，網站恢復正常。'});
}
if (p.startsWith('/api/admin/')) {
if (!isAdminReq(req)) return sendJson(res, 401, { error: '請先登入總管理後台'});
if (p === '/api/admin/overview' && req.method === 'GET') {
return sendJson(res, 200, {
ok: true, visits: visitsSummary(), maintenance: maintenanceOn(), notifyEnabled: !!(RESEND_API_KEY && NOTIFY_TO_EMAIL),
companies: root.companies.map(c => {
const owner = ownerOf(c);
return {
id: c.id, name: c.name, status: c.status, expired: companyExpired(c),
expiresAt: c.expiresAt, neverExpire:!!c.neverExpire, createdAt: c.createdAt || null,
ownerName: owner? owner.name: '', ownerAccount: owner? owner.account: '', ownerEmail: owner? (owner.email || ''): '',
ownerCreatedAt: owner? (owner.createdAt || null): null,
employeeCount: Array.isArray(c.members)? c.members.length: 0,
userCount: Array.isArray(c.members)? c.members.length: 0,
raidCount: Array.isArray(c.raids)? c.raids.length: 0
};
}),
resetRequests: root.resetRequests.filter(r => r.status === 'pending' && r.role === 'owner').map(r => {
const c = root.companies.find(x => x.id === r.companyId);
return { id: r.id, companyName: c? c.name: '', account: r.account, email: r.email, createdAt: r.createdAt};
})
});
}
if (p === '/api/admin/test-notify' && req.method === 'POST') {
await readBody(req);
if (!RESEND_API_KEY || !NOTIFY_TO_EMAIL) return sendJson(res, 200, { ok: false, message: '註冊通知信尚未開啟：寄信金鑰或通知信箱還沒設定好，無法寄測試信。'});
const r = await sendMail(NOTIFY_TO_EMAIL, '【公會出團排班表】測試通知信',
'這是一封測試通知信。\n\n收到這封信，代表「公會出團排班表」註冊通知信已開啟：有人註冊公會時，系統會寄信通知你到總管理後台開通。\n\n總管理後台：' + SITE_URL + '/admin\n時間：' + new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei'}));
if (r.ok) return sendJson(res, 200, { ok: true, message: '測試通知信已寄出，請到你的信箱查看（沒看到先看垃圾郵件）。'});
return sendJson(res, 200, { ok: false, message: '測試通知信寄送失敗：' + (r.error || '寄送失敗') + '。請確認寄信金鑰與通知信箱設定。'});
}
const b = await readBody(req);
if (p === '/api/admin/company-action') {
const c = root.companies.find(x => x.id === b.companyId);
if (!c) return sendJson(res, 400, { error: '找不到這個公會'});
const owner = ownerOf(c);
let message = '';
if (b.action === 'activate') {
c.status = 'active';
c.expiresAt = new Date(Date.now() + 7 * 86400e3).toISOString();
c.neverExpire = false; save();
message = '公會「' + c.name + '」已開通，期限到 ' + c.expiresAt.slice(0, 10) + '。';
if (owner && owner.email) {
const r = await sendMail(owner.email, '你的公會已開通，可以使用了',
'您好，感謝使用「公會出團排班表」\n\n你的公會已經開通，可以使用了！\n公會：' + c.name + '\n帳號：' + owner.account + '\n網站網址：' + SITE_URL + '\n登入時公會名稱填「' + c.name + '」，用你申請的密碼登入。\n\n\n1. 登入後先到「成員」新增成員角色名稱、職業、坦克／治療／輸出與裝等。\n2. 到「出團」建立團本：首領、集合時間、地點、需要人數與各職責名額。\n3. 每場出團點參加／請假／候補報名，集合時點到場／缺席點名。\n4. 「統計」看缺席次數與出席率，「公告」一鍵複製公告貼到公會群組。\n\n' + installText() + '\n\n・第一次打開或太久沒開，網站喚醒約需等 50 秒。\n・帳號密碼請記好，不要告訴任何人。\n・使用期限到 ' + c.expiresAt.slice(0, 10) + '，到期前請聯絡賣家延長，資料會保留。\n');
if (!r.ok) message += '開通信寄送失敗，請改用其他方式通知會長。';
}
} else if (b.action === 'disable') { c.status = 'disabled'; save(); message = '公會「' + c.name + '」已停用，資料保留。';}
else if (b.action === 'enable') { c.status = 'active'; save(); message = '公會「' + c.name + '」已啟用。';}
else if (b.action === 'extend7' || b.action === 'extend30') {
const days = b.action === 'extend7'? 7: 30;
const base = Math.max(Date.now(), c.expiresAt? Date.parse(c.expiresAt): 0);
c.expiresAt = new Date(base + days * 86400e3).toISOString();
c.neverExpire = false;
if (c.status!== 'pending') c.status = 'active';
save(); message = '公會「' + c.name + '」已延長 ' + days + ' 天，期限到 ' + c.expiresAt.slice(0, 10) + '。';
} else if (b.action === 'toggleNever') {
c.neverExpire =!c.neverExpire;
if (!c.neverExpire) c.expiresAt = new Date(Date.now() + 7 * 86400e3).toISOString();
save(); message = c.neverExpire? '公會「' + c.name + '」已設為永不到期。': '公會「' + c.name + '」改為會到期，期限先給 7 天到 ' + c.expiresAt.slice(0, 10) + '。';
} else if (b.action === 'delete') {
root.companies = root.companies.filter(x => x.id!== c.id);
Object.keys(root.sessions).forEach(k => { if (root.sessions[k].companyId === c.id) delete root.sessions[k];});
save(); message = '公會「' + c.name + '」已刪除。';
} else return sendJson(res, 400, { error: '不支援的操作'});
return sendJson(res, 200, { ok: true, message});
}
if (p === '/api/admin/review-reset') {
const r = root.resetRequests.find(x => x.id === b.requestId && x.status === 'pending');
if (!r) return sendJson(res, 400, { error: '找不到這筆重設申請'});
if (!b.approve) { r.status = 'rejected'; save(); return sendJson(res, 200, { ok: true, message: '已拒絕重設申請。'});}
const c = root.companies.find(x => x.id === r.companyId);
const user = c && c.users.find(u => u.id === r.userId);
if (!user) return sendJson(res, 400, { error: '找不到這個帳號'});
const temp = crypto.randomBytes(4).toString('hex');
setPw(user, temp); user.mustChangePassword = true; r.status = 'done'; save();
let message = '已核准重設，臨時密碼寄到申請人信箱。';
const mail = await sendMail(user.email, '你的臨時密碼',
'您好，你的密碼已重設。\n公會：' + c.name + '\n帳號：' + user.account + '\n臨時密碼：' + temp + '\n請用臨時密碼登入，登入後到「修改密碼」換成自己的新密碼。\n\n網站網址：' + SITE_URL + '\n');
if (!mail.ok) message = '已核准重設，但信寄不出去，臨時密碼是 ' + temp + '，請用其他方式告訴申請人。';
return sendJson(res, 200, { ok: true, message});
}
return sendJson(res, 404, { error: '找不到這個功能'});
}
return sendJson(res, 404, { error: '找不到這個頁面'});
} catch (e) {
console.error('伺服器錯誤：', e);
return sendJson(res, 500, { error: '伺服器錯誤，請稍後再試'});
}
});
initStorage().then(() => {
server.listen(PORT, () => console.log('公會出團排班表網站已啟動，連接埠 ' + PORT));
});
