import dotenv from 'dotenv';
import pg from 'pg';
import sharp from 'sharp';
import { spawnSync, execFileSync } from 'node:child_process';
import { S3Client, GetObjectCommand, PutObjectCommand, PutObjectAclCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
dotenv.config({ path: '/root/azul/app/backend/.env' });
const pm2=JSON.parse(execFileSync('pm2',['jlist'],{encoding:'utf8'})).find(x=>x.name==='azul-api');
if(pm2?.pm2_env?.env) Object.assign(process.env,pm2.pm2_env.env);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const s3 = new S3Client({ endpoint: process.env.SPACES_ENDPOINT, region: process.env.SPACES_REGION || 'us-east-1', credentials: { accessKeyId: process.env.SPACES_KEY, secretAccessKey: process.env.SPACES_SECRET } });
const bucket=process.env.SPACES_BUCKET, python='/root/azul/app/backend/.venv-face-ai/bin/python', worker='/root/azul/app/backend/scripts/upscale_profile_photo.py';
const rows=(await pool.query('SELECT id,user_id,object_key,original_object_key,public_url,content_type,byte_size,is_primary FROM profile_photos ORDER BY created_at,id')).rows;
let processed=0,already2k=0,failed=0;
try {
 console.log(`Starting legacy photo backfill: ${rows.length} records`);
 for(const row of rows){
  try {
   if(row.original_object_key){already2k++;continue;}
   const got=await s3.send(new GetObjectCommand({Bucket:bucket,Key:row.object_key}));
   const source=Buffer.from(await got.Body.transformToByteArray());
   const oriented=await sharp(source,{limitInputPixels:40_000_000,failOn:'error'}).rotate().jpeg({quality:98,chromaSubsampling:'4:4:4'}).toBuffer();
   const meta=await sharp(oriented).metadata(),edge=Math.max(meta.width||0,meta.height||0);
   if(edge>=2048){already2k++;continue;}
   const run=spawnSync(python,[worker],{input:oriented,maxBuffer:32*1024*1024,timeout:45000,env:{...process.env,OMP_NUM_THREADS:'1',OPENBLAS_NUM_THREADS:'1'}});
   if(run.error||run.status!==0||!run.stdout?.length)throw new Error(`AI failed: ${run.error?.message||run.stderr?.toString().slice(-500)||run.status}`);
   const output=await sharp(run.stdout,{limitInputPixels:40_000_000,failOn:'error'}).jpeg({quality:94,mozjpeg:true,chromaSubsampling:'4:4:4'}).toBuffer({resolveWithObject:true});
   if(Math.max(output.info.width,output.info.height)!==2048)throw new Error('output is not 2K');
   const originalKey=row.object_key,displayKey=`${row.object_key}.ai2k.jpg`;
   await s3.send(new PutObjectCommand({Bucket:bucket,Key:displayKey,Body:output.data,ContentLength:output.data.length,ContentType:'image/jpeg',CacheControl:'public, max-age=31536000, immutable'}));
   await s3.send(new PutObjectAclCommand({Bucket:bucket,Key:displayKey,ACL:'public-read'}));
   const check=await s3.send(new HeadObjectCommand({Bucket:bucket,Key:displayKey}));
   if(check.ContentLength!==output.data.length)throw new Error('uploaded derivative length mismatch');
   const url=`${(process.env.SPACES_CDN_BASE||'').replace(/\/$/,'')}/${displayKey}`;
   const client=await pool.connect();
   try{
    await client.query('BEGIN');
    await client.query("UPDATE profile_photos SET object_key=$2,original_object_key=$3,public_url=$4,content_type='image/jpeg',byte_size=$5 WHERE id=$1",[row.id,displayKey,originalKey,url,output.data.length]);
    if(row.is_primary)await client.query('UPDATE profiles SET avatar_url=$2,updated_at=now() WHERE user_id=$1',[row.user_id,url]);
    await client.query('COMMIT');
   }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
   processed++;
   console.log(`OK ${processed}: ${row.id} ${meta.width}x${meta.height} -> ${output.info.width}x${output.info.height}; original retained`);
  }catch(e){failed++;console.error(`FAILED ${row.id}: ${e.message}`);}
 }
 console.log(JSON.stringify({total:rows.length,processed,already2k,failed}));
 if(failed)process.exitCode=2;
}finally{await pool.end();}
