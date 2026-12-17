// Insert this block BEFORE the existing global error handler in src/server.js.
// Uses the existing `auth`, `asyncRoute`, `pool`, and admin_users table.
const requireAdmin = asyncRoute(async (req,res,next) => {
  const r = await pool.query('SELECT role FROM admin_users WHERE user_id=$1',[req.user.id]);
  if (!r.rowCount || r.rows[0].role !== 'admin') return res.status(403).json({error:'ADMIN_ONLY'});
  next();
});
app.get('/api/admin/me',auth,requireAdmin,asyncRoute(async(req,res)=>{
  res.json({admin:true,user:{id:req.user.id,email:req.user.email,full_name:req.user.full_name}});
}));
app.get('/api/admin/overview',auth,requireAdmin,asyncRoute(async(_req,res)=>{
  const [a,b,c,d,e,f,g]=await Promise.all([
    pool.query('SELECT COUNT(*)::int n FROM users'),
    pool.query("SELECT COUNT(*)::int n FROM users WHERE status='active'"),
    pool.query("SELECT COUNT(*)::int n FROM profile_verifications WHERE status='pending'"),
    pool.query('SELECT COUNT(*)::int n FROM chats'),
    pool.query('SELECT COUNT(*)::int n FROM likes'),
    pool.query('SELECT COUNT(*)::int n FROM matches'),
    pool.query('SELECT COUNT(*)::int n FROM community_posts')
  ]);
  res.json({metrics:{totalUsers:a.rows[0].n,activeUsers:b.rows[0].n,pendingKyc:c.rows[0].n,chats:d.rows[0].n,likes:e.rows[0].n,matches:f.rows[0].n,posts:g.rows[0].n}});
}));
app.get('/api/admin/users',auth,requireAdmin,asyncRoute(async(_req,res)=>{
  const r=await pool.query('SELECT id,full_name,email,age,country,status,created_at FROM users ORDER BY created_at DESC LIMIT 200');
  res.json({users:r.rows});
}));
app.get('/api/admin/kyc',auth,requireAdmin,asyncRoute(async(_req,res)=>{
  const r=await pool.query(`SELECT u.id,u.full_name,u.email,pv.status,pv.submitted_at FROM profile_verifications pv JOIN users u ON u.id=pv.user_id ORDER BY pv.submitted_at DESC LIMIT 200`);
  res.json({requests:r.rows});
}));
