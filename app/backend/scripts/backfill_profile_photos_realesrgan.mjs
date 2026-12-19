import dotenv from 'dotenv'; import pg from 'pg'; import sharp from 'sharp';
import { spawnSync, execFileSync } from 'node:child_process';
import { S3Client,GetObjectCommand,PutObjectCommand,PutObjectAclCommand,HeadObjectCommand } from '@aws-sdk/client-s3';
dotenv.config({path:'/root/azul/app/backend/.env'});
const pm=JSON.parse(execFileSync('/usr/bin/pm2',['jlist'],{encoding:'utf8'})).find(x=>x.name==='azul-api'); if(pm?.pm2_env?.env)Object.assign(process.env,pm.pm2_env.env);
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:1});
const s3=new S3Client({endpoint:process.env.SPACES_ENDPOINT,region:process.env.SPACES_REGION||'us-east-1',credentials:{accessKeyId:process.env.SPACES_KEY,secretAccessKey:process.env.SPACES_SECRET}});
const python='/root/azul/app/backend/.venv-face-ai/bin/python',worker='/root/azul/app/backend/scripts/upscale_profile_photo.py';
const rows=(await pool.query('SELECT id,user_id,object_key,original_object_key,public_url,content_type,byte_size,is_primary FROM profile_photos ORDER BY created_at,id')).rows;
let processed=0,alreadyNative=0,failed=0;
try {
 console.log(`Starting Real-ESRGAN profile-photo enhancement: ${rows.length} records`);
 for(const row of rows){try{
  const sourceKey=row.original_object_key||row.object_key;
  const got=await s3.send(new GetObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:sourceKey}));
  const source=Buffer.from(await got.Body.transformToByteArray());
  const oriented=await sharp(source,{limitInputPixels:40_000_000,failOn:'error'}).rotate().jpeg({quality:98,chromaSubsampling:'4:4:4'}).toBuffer();
  const meta=await sharp(oriented).metadata(),edge=Math.max(meta.width||0,meta.height||0);
  if(edge>=2048){alreadyNative++;console.log(`NATIVE ${row.id}: ${meta.width}x${meta.height}`);continue;}
  const run=spawnSync(python,[worker],{input:oriented,maxBuffer:32*1024*1024,timeout:180000,env:{...process.env,OMP_NUM_THREADS:'1',OPENBLAS_NUM_THREADS:'1'}});
  if(run.error||run.status!==0||!run.stdout?.length)throw new Error(`RealESRGAN failed: ${run.error?.message||run.stderr?.toString().slice(-500)||run.status}`);
  const body=Buffer.from(run.stdout),out=await sharp(body,{limitInputPixels:40_000_000,failOn:'error'}).metadata();
  if(Math.max(out.width||0,out.height||0)!==2048)throw new Error(`invalid output ${out.width}x${out.height}`);
  const displayKey=`${sourceKey}.realesrgan2k.jpg`;
  await s3.send(new PutObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:displayKey,Body:body,ContentLength:body.length,ContentType:'image/jpeg',CacheControl:'public, max-age=31536000, immutable'}));
  await s3.send(new PutObjectAclCommand({Bucket:process.env.SPACES_BUCKET,Key:displayKey,ACL:'public-read'}));
  const head=await s3.send(new HeadObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:displayKey}));if(head.ContentLength!==body.length)throw new Error('uploaded length mismatch');
  const url=`${(process.env.SPACES_CDN_BASE||'').replace(/\/$/,'')}/${displayKey}`;const c=await pool.connect();
  try{await c.query('BEGIN');await c.query("UPDATE profile_photos SET object_key=$2,original_object_key=$3,public_url=$4,content_type='image/jpeg',byte_size=$5 WHERE id=$1",[row.id,displayKey,sourceKey,url,body.length]);if(row.is_primary)await c.query('UPDATE profiles SET avatar_url=$2,updated_at=now() WHERE user_id=$1',[row.user_id,url]);await c.query('COMMIT');}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  processed++;console.log(`OK ${processed}: ${row.id} ${meta.width}x${meta.height} -> ${out.width}x${out.height}; original preserved`);
 }catch(e){failed++;console.error(`FAILED ${row.id}: ${e.message}`);}}
 console.log(JSON.stringify({total:rows.length,processed,alreadyNative,failed}));if(failed)process.exitCode=2;
}finally{await pool.end();}
