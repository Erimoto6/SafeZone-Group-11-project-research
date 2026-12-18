const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),{createRequire}=require('node:module');
const {COURSES,validateProfile}=require('../src/student-profile');
test('all seven full course names and numeric year-section values are validated',()=>{
 assert.equal(Object.keys(COURSES).length,7);assert.equal(COURSES.BSP,'Bachelor of Science in Psychology');assert.equal(COURSES.BSIE,'Bachelor of Science in Industrial Engineering');
 for(const course of Object.keys(COURSES))assert.deepEqual(validateProfile(course,'  4-3  '),{courseCode:course,section:'4-3'});
 for(const section of ['', ' '.repeat(8),'a'.repeat(41),'A\nB','4-','43','4-33','4-a','0-1','1-0','1_2','1/2'])assert.throws(()=>validateProfile('BSIT',section));
 for(const code of ['OTHER','__proto__',null,['BSIT']])assert.throws(()=>validateProfile(code,'1-1'));
});
test('client course options match backend and alerts group only the selected room',()=>{
 const source=fs.readFileSync(require.resolve('../../www/js/app.js'),'utf8');
 const courses=vm.runInNewContext(source.slice(source.indexOf('const COURSES ='),source.indexOf('const courseName'))+'\nCOURSES');
 assert.deepEqual(JSON.parse(JSON.stringify(courses)),COURSES);
 const code=source.slice(source.indexOf('function groupRoomAlerts('),source.indexOf('function alertDescription('));
 const group=vm.runInNewContext(code+'\ngroupRoomAlerts');
 const alerts=[{id:1,ts:10,roomId:1,type:'warning',metric:'hum',title:'Humidity'},{id:2,ts:20,roomId:1,type:'warning',metric:'hum',title:'Humidity'},{id:3,ts:30,roomId:2,type:'warning',metric:'hum',title:'Humidity'}];
 const groups=group(alerts,'1');assert.equal(groups.length,1);assert.equal(groups[0].times.length,1);assert.equal(groups[0].times[0].items[0].id,2);assert.equal(groups[0].times[0].items.length,1);assert.equal(alerts.length,3);
});
test('student signup stores profile and existing students can update only their own profile',async()=>{
 const base=createRequire(require.resolve('../src/routes/auth')),out={exports:{}};let profile=null,created=null; const codes=new Map();
 const pool={query:async(sql,args)=>{if(sql.startsWith('SELECT course_code'))return [[...(profile?[profile]:[])]];if(sql.startsWith('INSERT INTO student_profiles')){assert.equal(args[0],7);profile={courseCode:args[1],section:args[2]};return [{}];}throw Error('Unexpected SQL');}};
 vm.runInNewContext(fs.readFileSync(require.resolve('../src/routes/auth'),'utf8'),{module:out,Buffer,process:{env:{RATE_LIMIT:'off'}},console,require(name){
  if(name==='../db')return{pool};
  if(name==='../mail')return{sendSignupCode:async(email,code)=>{codes.set(email,code);}};
  if(name==='../auth')return{SECRET:'x'.repeat(40),publicUser:u=>u,requireAuth:(req,res,next)=>{req.user={id:7,role:req.headers['x-role']||'viewer',email_kind:'student'};next();}};
  if(name==='../users')return{createUser:async p=>{created=p;return 7;},getUser:async()=>({id:7})};
  return base(name);
 }});
 const express=base('express'),app=express();app.use(express.json());app.use(out.exports);app.use((e,req,res,next)=>res.status(e.status||500).json({error:e.message}));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 const call=async(path,method,body,role)=>{const r=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,headers:{'Content-Type':'application/json',...(role?{'x-role':role}:{})},body:JSON.stringify(body)});return{status:r.status,body:await r.json()};};
 try{
  const account={email:'student@iskolarngbayan.pup.edu.ph',phone:'09123456789',password:'testpass1'};
  assert.equal((await call('/register','POST',account)).status,400);
  const student={...account,courseCode:'BSIT',section:' 2-1 '};
  assert.equal((await call('/register','POST',student)).status,400);
  assert.equal((await call('/register/code','POST',{email:'student@gmail.com'})).status,400);
  assert.equal((await call('/register/code','POST',{email:student.email.toUpperCase()})).status,200);
  assert.equal((await call('/register/code','POST',{email:student.email})).status,429);
  const code=codes.get(student.email);
  const verify=(email,code)=>call('/register/verify','POST',{email,code});
  assert.equal((await verify('other@pup.edu.ph',code)).status,400);
  assert.equal((await verify(student.email,code === '123456' ? '654321' : '123456')).status,400);
  const verified=await verify(student.email,code);
  assert.equal(verified.status,200);
  assert.equal((await verify(student.email,code)).status,400);
  const verificationToken=verified.body.verificationToken;
  assert.equal((await call('/register','POST',{...student,email:'other@pup.edu.ph',verificationToken})).status,400);
  assert.equal((await call('/register','POST',{...student,verificationToken})).status,201);
  assert.equal((await call('/register','POST',{...student,verificationToken})).status,400);
  assert.deepEqual(created.profile,{courseCode:'BSIT',section:'2-1'});
  const faculty={...account,email:'faculty@pup.edu.ph'};
  assert.equal((await call('/register/code','POST',{email:faculty.email})).status,200);
  const facultyToken=(await verify(faculty.email,codes.get(faculty.email))).body.verificationToken;
  assert.equal((await call('/register','POST',{...faculty,verificationToken:facultyToken})).status,201);
  assert.equal(created.profile,null,'faculty registration does not require course or section');
  assert.equal(created.kind,'faculty');
  assert.equal((await call('/me/student-profile','PUT',{courseCode:'BSP',section:'1-2'},'admin')).status,403);
  assert.equal((await call('/me/student-profile','PUT',{courseCode:'BSIE',section:'2-3',userId:99})).status,200);
  assert.deepEqual(profile,{courseCode:'BSIE',section:'2-3'});
 }finally{await new Promise(r=>server.close(r));}
});

test('alert descriptions use historical values beneath separate time headings',()=>{
 const source=fs.readFileSync(require.resolve('../../www/js/app.js'),'utf8');
 const code=source.slice(source.indexOf('function alertDescription('),source.indexOf('function alertTimeline('));
 const sentence=vm.runInNewContext(code+'\nalertDescription',{withUnit:(k,v)=>v+(k==='temp'?' °C':'')});
 const alert={ts:Date.UTC(2026,10,9,13),type:'exceeded',metric:'temp',title:'Demo: High Temperature Level',value:32};
 assert.match(sentence(alert),/^Threshold alert: The recorded temperature was 32 °C\./);
 assert.match(sentence({...alert,type:'warning'}),/warning threshold/);
 assert.match(sentence({...alert,type:'normal'}),/returned to normal/);
 assert.match(sentence({...alert,type:'ventilation',title:'Ventilation Stopped'}),/deactivated/);
});

test('timeline organizes by date then time, never by threshold',()=>{
 const source=fs.readFileSync(require.resolve('../../www/js/app.js'),'utf8');
 const fn=vm.runInNewContext(source.slice(source.indexOf('function groupRoomAlerts('),source.indexOf('function alertDescription('))+'\ngroupRoomAlerts');
 const alerts=[{id:1,ts:new Date(2026,10,8,13).getTime(),roomId:1,type:'exceeded',metric:'hum'}, {id:2,ts:new Date(2026,10,9,13).getTime(),roomId:1,type:'exceeded',metric:'hum'}, {id:3,ts:new Date(2026,10,9,14).getTime(),roomId:1,type:'warning',metric:'temp'}];
 const days=fn(alerts,1);assert.equal(days.length,2);assert.equal(days[0].times.length,2);assert.equal(days[0].times[0].items[0].id,3);assert.equal(days[0].times[1].items[0].id,2);assert.equal(days[1].times[0].items[0].id,1);
});

test('formal descriptions use saved event thresholds and identify simulated fan updates',()=>{
 const source=fs.readFileSync(require.resolve('../../www/js/app.js'),'utf8');
 const code=source.slice(source.indexOf('function alertDescription('),source.indexOf('function alertTimeline('));
 const describe=vm.runInNewContext(code+'\nalertDescription',{withUnit:(k,v)=>v+(k==='temp'?' °C':' %')});
 const alert={type:'exceeded',metric:'temp',title:'High Temperature',value:32,body:'Temperature reached 32. Warning: 30; limit: 32. No SMS was sent.'};
 assert.match(describe(alert),/configured limit of 32 °C/);
 assert.match(describe({...alert,type:'warning'}),/warning threshold of 30 °C/);
 assert.match(describe({type:'ventilation',title:'Ventilation Activated',body:'No hardware command was sent.'}),/simulated status change/);
});

test('one entry per threshold per time block keeps the strongest event without changing records',()=>{
 const source=fs.readFileSync(require.resolve('../../www/js/app.js'),'utf8');
 const group=vm.runInNewContext(source.slice(source.indexOf('function groupRoomAlerts('),source.indexOf('function alertDescription('))+'\ngroupRoomAlerts');
 const base=new Date(2026,10,9,13).getTime();
 const alerts=[{id:1,ts:base+1000,roomId:1,type:'exceeded',metric:'hum',title:'Humidity'},{id:2,ts:base+2000,roomId:1,type:'warning',metric:'hum',title:'Humidity'},{id:3,ts:base+3000,roomId:1,type:'warning',metric:'temp',title:'Temperature'},{id:4,ts:base+61000,roomId:1,type:'warning',metric:'hum',title:'Humidity'}];
 const times=group(alerts,1)[0].times;assert.equal(times.length,2);assert.equal(times[0].items.length,1);assert.equal(times[1].items.length,2);assert.equal(times[1].items.find(a=>a.metric==='hum').id,1);assert.equal(alerts.length,4);
});

test('QA webmail validation rejects malformed addresses and personal or look-alike domains on both client and server',()=>{
 const validation=require('../src/validate');
 const source=fs.readFileSync(require.resolve('../../www/js/app.js'),'utf8');
 const client=vm.runInNewContext(source.slice(source.indexOf('const normEmail ='),source.indexOf('const emailHint ='))+'\nemailKind',{WEBMAIL:validation.WEBMAIL});
 for(const [email,kind] of [['student@iskolarngbayan.pup.edu.ph','student'],['Faculty.Name@PUP.EDU.PH','faculty'],['a@pup.edu.ph','faculty']]){
  assert.equal(validation.emailKind(email),kind);assert.equal(client(email),kind);
 }
 for(const email of ['','person@gmail.com','person@yahoo.com','broken@','name..extra@pup.edu.ph','name.@pup.edu.ph','.name@pup.edu.ph','name@pup.edu.ph.evil','name@sub.pup.edu.ph','name@@pup.edu.ph','a'.repeat(65)+'@pup.edu.ph']){
  assert.equal(validation.emailKind(email),null,email);assert.equal(client(email),null,email);
 }
});
