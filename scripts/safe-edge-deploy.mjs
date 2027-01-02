// Fail-closed deploy planner. Never redeploy a live-only version from an old Git tree.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, posix } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd:root, maxBuffer:32*1024*1024 });
const revFile = (rev,path) => {
  try { return git("show",rev+":"+path) } catch { return null }
};
const cli = (...args) => execFileSync("supabase", args, { cwd:root, maxBuffer:32*1024*1024, encoding:"utf8", stdio:["ignore","pipe","pipe"] });
const jsonFile = path => JSON.parse(readFileSync(path,"utf8"));
const owned = jsonFile(join(root,"knowledge/supabase-ownership.json"));
const ownedFunctions = new Set(owned.ownedFunctions);
const check = (ok,message) => { if(!ok) throw new Error(message) };
const rev = value => {
  check(/^[a-f0-9]{40}$/.test(value),"Expected exact git commit");
  return git("rev-parse",value+"^{commit}").toString().trim()
};
const parseConfigJwt = (config,slug) => {
  const text=config?.toString()??"";
  const section=text.split(/\r?\n\s*\[/).find(x=>x.startsWith("functions."+slug+"]")||x.startsWith("[functions."+slug+"]"));
  const match=section?.match(/^verify_jwt\s*=\s*(true|false)\b/m);
  return match?match[1]==="true":true;
};
const treePaths = revision=>git("ls-tree","-r","--name-only",revision,"supabase/functions").toString().trim().split("\n").filter(Boolean);
const functionsRoot="supabase/functions/";
export function planTargets(paths,allOwned,graph,isolated=[],relocated={}) {
  const known=new Set(allOwned), excluded=new Set(isolated), targets=new Set(), changed=new Set(paths), migrations=[];
  if(paths.includes("supabase/config.toml")||paths.includes("knowledge/supabase-ownership.json")) allOwned.forEach(f=>targets.add(f));
  for(const path of paths){
    if(path.startsWith("supabase/migrations/")){
      const name=path.slice("supabase/migrations/".length);
      check(/^\d{14}_[a-zA-Z0-9_]+\.sql$/.test(name),"Unexpected migration path: "+path);
      migrations.push(name);continue;
    }
    if(!path.startsWith(functionsRoot))continue;
    const rel=path.slice(functionsRoot.length), dir=rel.split("/")[0];
    if(dir==="_shared"){
      const adminCopy=relocated[rel];
      check(!adminCopy||changed.has(functionsRoot+adminCopy),"Reconcile protected admin-api dependency before deployment: "+rel);
      const pending=[path], seen=new Set();
      while(pending.length){
        const node=pending.pop();
        if(seen.has(node))continue;seen.add(node);
        const name=node.slice(functionsRoot.length).split("/")[0];
        if(known.has(name))targets.add(name);
        for(const parent of graph.get(node)??[])pending.push(parent);
      }
    }else if(known.has(dir))targets.add(dir);
    else if(!excluded.has(dir))throw new Error("Unowned function change: "+dir);
  }
  return {targets:[...targets].sort(),migrations:[...new Set(migrations)].sort()};
}
function dependencyGraph(revisions){
  const graph=new Map();
  for(const revision of new Set(revisions)){
    const files=new Set(treePaths(revision));
    for(const path of files){
      if(!/\.(?:ts|tsx|js|mjs|json)$/.test(path))continue;
      const bytes=revFile(revision,path);if(!bytes)continue;
      for(const m of bytes.toString().matchAll(/(["'])(\.{1,2}\/[^"'\s]+)\1/g)){
        const candidate=posix.normalize(posix.join(posix.dirname(path),m[2]));
        if(!files.has(candidate))continue;
        if(!graph.has(candidate))graph.set(candidate,new Set());
        graph.get(candidate).add(path);
      }
    }
  }
  return graph
}
function createPlan(beforeRaw,headRaw,mode){
  const head=rev(headRaw),before=rev(beforeRaw);
  const source=join(root,"knowledge/admin-api-live-source.json");
  const relocated=existsSync(source)?jsonFile(source).relocated:{};
  const paths=git("diff","--name-only",before,head).toString().split("\n").filter(Boolean);
  const result=planTargets(paths,[...ownedFunctions],dependencyGraph([before,head]),owned.isolatedFunctions,relocated);
  if(mode==="manual")result.targets=[...ownedFunctions].sort();
  check(mode==="manual"||mode==="push","Unknown trigger");
  // No pre-existing migration may be altered or removed by a normal deploy.
  for(const m of result.migrations){
    const p="supabase/migrations/"+m;
    check(!revFile(before,p)&&revFile(head,p),"Migration must be a new immutable file: "+m);
  }
  return {project:owned.projectRef,before,head,mode,...result};
}
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
function allFiles(dir){
  const list=[];
  for(const item of readdirSync(dir,{withFileTypes:true})){
    const path=join(dir,item.name);
    if(item.isDirectory())list.push(...allFiles(path));
    else {check(item.isFile(),"Unexpected non-file in live bundle");list.push(path)}
  }
  return list;
}
function bundleFiles(dir,slug){
  const filesRoot=join(dir,"supabase/functions");
  const files=allFiles(filesRoot).map(path=>[functionsRoot+relative(filesRoot,path),readFileSync(path)]);
  check(files.some(([p])=>p===functionsRoot+slug+"/index.ts"),"Missing live entrypoint: "+slug);
  check(files.every(([p])=>p.startsWith(functionsRoot+slug+"/")||p.startsWith(functionsRoot+"_shared/")),"Unexpected files in "+slug+" bundle");
  return files.sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
}
export function bundleHash(files){
  return sha(JSON.stringify(files.map(([p,bytes])=>[p,sha(bytes)]).sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0)));
}
function download(slug,project){
  const dir=mkdtempSync(join(tmpdir(),"line-report-edge-"));
  try{
    mkdirSync(join(dir,"supabase"));
    writeFileSync(join(dir,"supabase/config.toml"),readFileSync(join(root,"supabase/config.toml")));
    cli("functions","download",slug,"--project-ref",project,"--use-api","--workdir",dir);
    return bundleFiles(dir,slug);
  }finally{rmSync(dir,{recursive:true,force:true})}
}
const listFunctions=project=>{
  const result=JSON.parse(cli("functions","list","--project-ref",project,"--output","json"));
  check(Array.isArray(result),"Unexpected function list format");
  return new Map(result.map(f=>[f.slug,f]));
};
function matchesRevision(files,revision,slug,verifyJwt){
  if(parseConfigJwt(revFile(revision,"supabase/config.toml"),slug)!==verifyJwt)return false;
  return files.every(([path,bytes])=>revFile(revision,path)?.equals(bytes));
}
function checkPlan(plan){
  check(plan.project===owned.projectRef,"Wrong project");
  check(plan.head===rev(plan.head)&&plan.before===rev(plan.before),"Invalid commit");
  check(git("rev-parse","HEAD").toString().trim()===plan.head,"Checkout does not match plan");
  check(plan.targets.every(f=>ownedFunctions.has(f)),"Unowned function target");
  check(new Set(plan.targets).size===plan.targets.length,"Duplicate function target");
}
function preflight(plan){
  checkPlan(plan);
  if(!plan.targets.length)return {...plan,deploy:[],skip:[]};
  const live=listFunctions(plan.project), deploy=[],skip=[];
  const approvalPath=join(root,"knowledge/edge-deploy-baseline.json");
  const approved=existsSync(approvalPath)?jsonFile(approvalPath):{};
  const functionTree=git("rev-parse",plan.head+":supabase/functions").toString().trim();
  const cfgHash=sha(revFile(plan.head,"supabase/config.toml"));
  const errors=[];
  for(const slug of plan.targets){
    const entry=live.get(slug);
    if(!entry){
      if(revFile(plan.before,functionsRoot+slug+"/index.ts")||!revFile(plan.head,functionsRoot+slug+"/index.ts")){
        errors.push(slug+": missing live function");continue
      }
      deploy.push({slug,version:null,verifyJwt:null,digest:null});continue
    }
    check(entry.status==="ACTIVE"&&typeof entry.verify_jwt==="boolean"&&Number.isInteger(entry.version),"Unexpected live metadata: "+slug);
    const files=download(slug,plan.project);
    const digest=bundleHash(files);
    if(matchesRevision(files,plan.head,slug,entry.verify_jwt)){
      skip.push({slug,version:entry.version,digest});continue;
    }
    const exception=approved.functions?.[slug];
    const approvedExact=approved.project===plan.project&&approved.functionTree===functionTree&&approved.configSha256===cfgHash&&
      exception?.version===entry.version&&exception?.verifyJwt===entry.verify_jwt&&exception?.bundleHash===digest;
    if(!matchesRevision(files,plan.before,slug,entry.verify_jwt)&&!approvedExact){
      errors.push(slug+": live bundle differs from previous Git source; reconcile before deployment");
      continue;
    }
    deploy.push({slug,version:entry.version,verifyJwt:entry.verify_jwt,digest});
  }
  check(!errors.length,"Unsafe deployment blocked before changes: "+errors.join("; "));
  return {...plan,deploy,skip}
}
export function parseMigrationList(text,localVersions){
  const lines=text.split(/\r?\n/),local=new Set(),remote=new Set();
  for(const line of lines){
    const m=line.match(/^\s*(\d{14})?\s*\|\s*(\d{14})?\s*\|/);
    if(m){if(m[1])local.add(m[1]);if(m[2])remote.add(m[2]);}
  }
  check(local.size===localVersions.length&&localVersions.every(v=>local.has(v))&&remote.size>0,
    "Cannot reliably parse complete migration history");
  return remote;
}
function migrate(plan){
  checkPlan(plan);
  const dir=join(root,"supabase/migrations");
  const names=readdirSync(dir).filter(n=>/^\d{14}_.+\.sql$/.test(n));
  const versions=names.map(n=>n.slice(0,14));
  check(new Set(versions).size===versions.length,"Duplicate local migration version");
  const allowed=new Set(plan.migrations.map(n=>n.slice(0,14)));
  const remote=parseMigrationList(cli("migration","list","--linked"),versions);
  const pending=names.filter(n=>!remote.has(n.slice(0,14)));
  check(pending.every(n=>allowed.has(n.slice(0,14))),"Unrelated local pending migrations; refusing to change history");
  if(!pending.length){console.log("All intended migrations already applied; leaving remote history unchanged.");return}
  const temporary=[];
  try{
    for(const v of remote){
      if(versions.includes(v))continue;
      const path=join(dir,v+"_remote_already_applied.sql");
      check(!existsSync(path),"Unexpected history placeholder collision");
      writeFileSync(path,"-- Already present in remote migration history. Temporary comparison only.\n",{flag:"wx"});temporary.push(path);
    }
    const combined=[...new Set([...versions,...remote])];
    const again=parseMigrationList(cli("migration","list","--linked"),combined);
    check(again.size===remote.size&&[...remote].every(v=>again.has(v)),"Remote migration history changed during preflight");
    const dry=cli("db","push","--linked","--dry-run","--include-all");
    const willApply=[...new Set(dry.match(/\d{14}_[a-zA-Z0-9_]+\.sql/g)??[])].sort();
    check(willApply.join(",")===[...pending].sort().join(","),"Dry-run did not confirm exactly the intended migrations");
    console.log("Confirmed migration dry-run: "+willApply.join(", "));
    cli("db","push","--linked","--include-all","--yes");
    const after=parseMigrationList(cli("migration","list","--linked"),combined);
    check([...remote].every(v=>after.has(v))&&pending.every(n=>after.has(n.slice(0,14)))&&after.size===remote.size+pending.length,
      "Migration history after deployment differed from plan");
    console.log("Migration history preserved; new migrations applied.");
  }finally{for(const path of temporary)rmSync(path)}
}
function deploy(plan){
  checkPlan(plan);
  check(Array.isArray(plan.deploy)&&Array.isArray(plan.skip)&&
    [...plan.deploy,...plan.skip].map(x=>x.slug).sort().join(",")===plan.targets.join(","),"Invalid preflight");
  for(const item of plan.deploy){
    const entry=listFunctions(plan.project).get(item.slug);
    check(item.version===null?!entry:entry?.version===item.version&&entry.verify_jwt===item.verifyJwt,
      "Live function changed during deploy: "+item.slug);
    console.log("Deploying "+item.slug);
    cli("functions","deploy",item.slug,"--project-ref",plan.project,"--use-api");
    const after=listFunctions(plan.project).get(item.slug);
    check(after?.status==="ACTIVE","Function inactive after deploy: "+item.slug);
    const files=download(item.slug,plan.project);
    check(matchesRevision(files,plan.head,item.slug,after.verify_jwt),"Deployed bundle differs from reviewed Git source: "+item.slug);
    console.log("Verified "+item.slug+" v"+after.version);
  }
}
function main(){
  const [op,...args]=process.argv.slice(2);
  if(op==="plan"){const [before,head,mode]=args;console.log(JSON.stringify(createPlan(before,head,mode),null,2));}
  else if(op==="preflight"){const plan=jsonFile(args[0]);console.log(JSON.stringify(preflight(plan),null,2));}
  else if(op==="migrate"){migrate(jsonFile(args[0]));}
  else if(op==="deploy"){deploy(jsonFile(args[0]));}
  else throw new Error("Usage: plan <before> <head> <push|manual> | preflight <plan> | migrate <preflight> | deploy <preflight>")
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  try{main()}catch(err){console.error(String(err.message??err));process.exitCode=1}
}
