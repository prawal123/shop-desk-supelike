
// ShopDesk local backend adapter.
// It preserves the original app's data API while storing everything in IndexedDB.
const DB_NAME = 'shopdesk-local-v1';
const DB_VERSION = 1;
const TABLES = ['profiles','employees','duty_schedules','attendance_records','break_records',
  'sales_records','sales_targets','activity_logs','admin_adjustments','notifications'];
let dbPromise;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve,reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('records')) {
        const s = db.createObjectStore('records',{keyPath:'key'});
        s.createIndex('table','table',{unique:false});
      }
      if (!db.objectStoreNames.contains('users')) db.createObjectStore('users',{keyPath:'id'});
      if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos',{keyPath:'path'});
    };
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
  });
  return dbPromise;
}
const uid=()=>crypto.randomUUID();
const now=()=>new Date().toISOString();
const istDate=()=>new Date(Date.now()+330*60000).toISOString().slice(0,10);
function tx(store,mode='readonly') { return openDB().then(db=>db.transaction(store,mode).objectStore(store)); }
async function getAll(store) {
  const s=await tx(store);
  return new Promise((resolve,reject)=>{const r=s.getAll();r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
}
async function getOne(store,key) {
  const s=await tx(store);
  return new Promise((resolve,reject)=>{const r=s.get(key);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
}
async function put(store,value) {
  const s=await tx(store,'readwrite');
  return new Promise((resolve,reject)=>{const r=s.put(value);r.onsuccess=()=>resolve(value);r.onerror=()=>reject(r.error);});
}
async function del(store,key) {
  const s=await tx(store,'readwrite');
  return new Promise((resolve,reject)=>{const r=s.delete(key);r.onsuccess=()=>resolve();r.onerror=()=>reject(r.error);});
}
async function rows(table) {
  return (await getAll('records')).filter(x=>x.table===table).map(x=>x.row);
}
async function saveRow(table,row) {
  const value={...row};
  if (!value.id) value.id=uid();
  await put('records',{key:`${table}:${value.id}`,table,row:value});
  return value;
}
async function removeRow(table,id) { await del('records',`${table}:${id}`); }
function result(data=null,error=null){return {data,error};}
function err(message){return {message:String(message)};}
let currentUser=null;

async function ensureSeedAdmin(){
  const users=await getAll('users');
  if(!users.length){
    const id=uid();
    await put('users',{id,email:'admin@shopdesk.local',password:'ShopDesk@123',role:'admin'});
    await saveRow('profiles',{id,full_name:'Shop Owner',role:'admin',created_at:now()});
  }
}

const sessionFromUser=u=>u?({access_token:'local',token_type:'bearer',user:{id:u.id,email:u.email}}):null;

class Query {
  constructor(table){this.table=table;this.filters=[];this.sort=[];this.max=null;this.action='select';this.payload=null;this.conflict=null;}
  select(){return this;}
  eq(k,v){this.filters.push(r=>r[k]===v);return this;}
  in(k,values){this.filters.push(r=>values.includes(r[k]));return this;}
  order(k,opt={}){this.sort.push([k,opt.ascending!==false]);return this;}
  limit(n){this.max=n;return this;}
  insert(value){this.action='insert';this.payload=value;return this;}
  update(value){this.action='update';this.payload=value;return this;}
  delete(){this.action='delete';return this;}
  upsert(value,opt={}){this.action='upsert';this.payload=value;this.conflict=opt.onConflict||'id';return this;}
  maybeSingle(){this.single=true;return this.execute();}
  single(){this.single=true;return this.execute();}
  then(resolve,reject){return this.execute().then(resolve,reject);}
  async execute(){
    try{
      let list=await rows(this.table);
      if(this.action==='select'){
        list=list.filter(r=>this.filters.every(f=>f(r)));
        for(const [k,asc] of this.sort.slice().reverse()) list.sort((a,b)=>((a[k]??'')>(b[k]??'')?1:(a[k]??'')<(b[k]??'')?-1:0)*(asc?1:-1));
        if(this.max!=null) list=list.slice(0,this.max);
        return result(this.single?(list[0]||null):list);
      }
      if(this.action==='insert'){
        const input=Array.isArray(this.payload)?this.payload:[this.payload];
        const out=[];
        for(const r of input){
          if(this.table==='profiles' && (await rows('profiles')).some(x=>x.id===r.id)) throw Error('Profile already exists');
          out.push(await saveRow(this.table,{created_at:now(),...r}));
        }
        return result(Array.isArray(this.payload)?out:out[0]);
      }
      if(this.action==='update'){
        const matches=list.filter(r=>this.filters.every(f=>f(r)));
        const out=[];
        for(const r of matches) out.push(await saveRow(this.table,{...r,...this.payload}));
        return result(out);
      }
      if(this.action==='delete'){
        const matches=list.filter(r=>this.filters.every(f=>f(r)));
        for(const r of matches) await removeRow(this.table,r.id);
        return result(matches);
      }
      if(this.action==='upsert'){
        const keys=this.conflict.split(',');
        const found=list.find(r=>keys.every(k=>r[k]===this.payload[k]));
        return result(await saveRow(this.table,found?{...found,...this.payload}:{created_at:now(),...this.payload}));
      }
      return result([]);
    }catch(e){return result(null,err(e.message));}
  }
}

async function localRpc(name,args={}){
  const emp=currentEmployee();
  if(name==='start_shift'){
    if(!emp) throw Error('Employee profile is not linked');
    if(!emp.active) throw Error('Your account is inactive. Contact the admin.');
    const d=istDate();
    if((await rows('attendance_records')).some(r=>r.employee_id===emp.id&&r.work_date===d)) throw Error('A shift record already exists for today');
    const old=(await rows('attendance_records')).filter(r=>r.employee_id===emp.id&&!r.check_out_at&&r.work_date<d);
    for(const a of old){
      await saveRow('attendance_records',{...a,status:'incomplete'});
      for(const b of (await rows('break_records')).filter(x=>x.attendance_id===a.id&&!x.ended_at)) await saveRow('break_records',{...b,ended_at:now()});
    }
    const schedules=(await rows('duty_schedules')).filter(x=>x.employee_id===emp.id&&x.effective_from<=d&&(!x.effective_to||x.effective_to>=d));
    const schedule=schedules.sort((a,b)=>(b.effective_from||'').localeCompare(a.effective_from||''))[0];
    const a=await saveRow('attendance_records',{employee_id:emp.id,work_date:d,scheduled_minutes:schedule?.scheduled_minutes||720,
      check_in_at:now(),check_out_at:null,opening_photo_path:args.p_opening_photo_path,closing_photo_path:null,
      opening_share_status:'pending',closing_share_status:'pending',status:'on_duty',credited_minutes:null});
    return a.id;
  }
  if(name==='start_break'||name==='end_break'){
    if(!emp) throw Error('Employee profile is not linked');
    const a=(await rows('attendance_records')).find(x=>x.employee_id===emp.id&&x.work_date===istDate()&&!x.check_out_at);
    if(!a) throw Error('No active shift');
    const bs=(await rows('break_records')).filter(x=>x.attendance_id===a.id);
    const active=bs.find(x=>!x.ended_at);
    if(name==='start_break'){
      if(active) throw Error('A break is already active');
      const b=await saveRow('break_records',{attendance_id:a.id,employee_id:emp.id,started_at:now(),ended_at:null});
      await saveRow('attendance_records',{...a,status:'on_break'});return b.id;
    }
    if(!active) throw Error('No active break');
    await saveRow('break_records',{...active,ended_at:now()});
    await saveRow('attendance_records',{...a,status:'on_duty'});return null;
  }
  if(name==='close_shift'){
    if(!emp) throw Error('Employee profile is not linked');
    const a=(await rows('attendance_records')).find(x=>x.employee_id===emp.id&&x.work_date===istDate()&&!x.check_out_at);
    if(!a) throw Error('No active shift');
    const end=Date.now();
    const breaks=(await rows('break_records')).filter(x=>x.attendance_id===a.id);
    if(breaks.some(x=>!x.ended_at)) throw Error('End your break before closing the shop');
    const breakMs=breaks.reduce((n,b)=>n+(new Date(b.ended_at)-new Date(b.started_at)),0);
    const credited=Math.max(0,Math.floor((end-new Date(a.check_in_at).getTime()-breakMs)/60000));
    const complete=credited>=Number(a.scheduled_minutes||720);
    const updated=await saveRow('attendance_records',{...a,check_out_at:now(),closing_photo_path:args.p_closing_photo_path,
      credited_minutes:credited,status:complete?'completed':'incomplete'});
    return {attendance_id:updated.id,credited_minutes:credited};
  }
  if(name==='submit_sales'){
    if(!emp) throw Error('Employee profile is not linked');
    const d=istDate(), list=await rows('sales_records');
    const old=list.find(x=>x.employee_id===emp.id&&x.work_date===d);
    const value={employee_id:emp.id,work_date:d,total_amount:Number(args.p_total),bill_count:Number(args.p_bills),
      cash_amount:Number(args.p_cash),upi_amount:Number(args.p_upi),card_amount:Number(args.p_card),other_amount:Number(args.p_other),
      remarks:args.p_remarks||'',status:'pending',review_note:null,reviewed_at:null};
    if(Math.abs(value.total_amount-(value.cash_amount+value.upi_amount+value.card_amount+value.other_amount))>0.01) throw Error('Payment breakdown must equal total sales');
    await saveRow('sales_records',{...old,...value,created_at:old?.created_at||now()});return null;
  }
  if(name==='set_share_status'){
    const a=(await rows('attendance_records')).find(x=>x.id===args.p_attendance_id);
    if(a){const key=args.p_kind==='opening'?'opening_share_status':'closing_share_status';await saveRow('attendance_records',{...a,[key]:args.p_status});}
    return null;
  }
  throw Error(`Unknown local action: ${name}`);
}
function currentEmployee(){
  if(!currentUser)return null;
  // resolved synchronously from the in-memory workspace cache
  return currentUser.employee||null;
}
async function ensureCurrentEmployee(){
  if(!currentUser)return;
  currentUser.employee=(await rows('employees')).find(e=>e.profile_id===currentUser.id)||null;
}
async function createEmployee(body){
  const email=String(body.full_name||'').trim(); // email is optional in offline mode
  const login=String(body.email||'').trim().toLowerCase();
  const password=String(body.password||'');
  const name=String(body.full_name||'').trim(), code=String(body.employee_code||'').trim().toUpperCase();
  if(!name||!code||!login||!password) throw Error('Name, Employee ID, login email and password are required');
  if(password.length<4) throw Error('Password must be at least 4 characters');
  if((await rows('employees')).some(e=>e.employee_code===code)) throw Error(`Employee ID ${code} is already used`);
  if((await getAll('users')).some(u=>u.email===login)) throw Error('This login email is already used');
  const id=uid();
  await put('users',{id,email:login,password,role:'employee'});
  await saveRow('profiles',{id,full_name:name,role:'employee',created_at:now()});
  const employee=await saveRow('employees',{profile_id:id,full_name:name,employee_code:code,phone:String(body.phone||''),joining_date:istDate(),active:true,created_at:now()});
  await saveRow('duty_schedules',{employee_id:employee.id,scheduled_minutes:Number(body.scheduled_minutes||720),effective_from:istDate()});
  return employee;
}


export const localDB={
  auth:{
    async signInWithPassword({email,password}){
      await ensureSeedAdmin();
      const u=(await getAll('users')).find(x=>x.email===String(email).toLowerCase()&&x.password===password);
      if(!u)return result(null,err('Invalid login credentials'));
      currentUser=u;await ensureCurrentEmployee();
      const session=sessionFromUser(u);localStorage.setItem('shopdesk_session',JSON.stringify({id:u.id}));
      return result({session});
    },
    async getSession(){
      await ensureSeedAdmin();
      const saved=JSON.parse(localStorage.getItem('shopdesk_session')||'null');
      if(saved){currentUser=await getOne('users',saved.id);await ensureCurrentEmployee();}
      return result({session:sessionFromUser(currentUser)});
    },
    async signOut(){currentUser=null;localStorage.removeItem('shopdesk_session');return result(null);},
    onAuthStateChange(){return {data:{subscription:{unsubscribe(){}}}};}
  },
  from(table){return new Query(table);},
  async rpc(name,args){try{return result(await localRpc(name,args));}catch(e){return result(null,err(e.message));}},
  storage:{from(){
    return {
      async upload(path,blob){try{const data=await blobToDataURL(blob);await put('photos',{path,data,type:blob.type||'image/jpeg'});return result({path});}catch(e){return result(null,err(e.message));}},
      async createSignedUrl(path){const p=await getOne('photos',path);return result(p?{signedUrl:p.data}:null);}
    };
  }},
  functions:{async invoke(name,{body}={}){try{if(name!=='create-employee')throw Error('Unknown local function');return result({employee:await createEmployee(body||{})});}catch(e){return result(null,err(e.message));}}}
};
export function getLocalDB(){return localDB;}
async function blobToDataURL(blob){
  return await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=()=>reject(r.error);r.readAsDataURL(blob);});
}

