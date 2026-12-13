import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sqlite3 from 'sqlite3';
import { initializeLearningSchema } from '../../models/database/learningSchema.js';
import { LearningCoordinator } from './LearningCoordinator.js';
import { SelfImprovementEngine, setSkillForger } from './SelfImprovementEngine.js';
import { processExperiences, recordExperience, recordReview } from './experience.js';
import { skillProposal } from './skillReview.js';
import { reviewStrategy, rankRetries, evaluateStrategy } from './strategyReview.js';
import { skillIdentity } from '../../utils/skillTrust.js';

let service, engine, now;
const user = 'example';
const tools = [{ tool_name: 'read_file', status: 'completed' }, { tool_name: 'list_files', status: 'completed' }];
beforeEach(async () => {
  const db = new sqlite3.Database(':memory:');
  await initializeLearningSchema(db);
  now = 1900000000000;
  service = new LearningCoordinator(db, { clock: () => now });
  engine = new SelfImprovementEngine(service);
  await service.run('CREATE TABLE agent_executions(id, user_id, agent_id, conversation_id, status, start_time, end_time)');
  await service.run('CREATE TABLE goals(id,user_id,status)');
});
afterEach(async () => new Promise(resolve => service.db.close(resolve)));

async function chat(id, rows = tools, context = {}, state = 'completed') {
  await service.run('INSERT INTO agent_executions VALUES(?,?,?,?,?,?,?)',[id,user,'agent','thread',state,now,now+1]);
  const work = await service.work(user,'agent',id,state);
  await recordExperience(service,user,work.id,'agent',id,state,rows,context);
  now += 100;
  return work;
}

describe('experience pipeline', () => {
  it('skips corrected examples and duplicate deliveries; keeps team decisions separate', async () => {
    const first = await chat('one');
    await chat('two', [{tool_name:'save_agent_memory', status:'completed', input:'{"memory_type":"correction"}', output:'{"success":true,"id":"m"}'}]);
    expect(await service.get("SELECT outcome FROM learning_events WHERE work_id=? AND type='review'",[first.id])).toEqual({outcome:'unknown'});
    await recordReview(service,user,'card',1,false);
    await recordReview(service,user,'card',2,true);
    await recordReview(service,user,'card',2,true);
    await chat('bad',[{status:'completed',output:'{"success":false}'}]);
    const work = await chat('good');
    await recordExperience(service,user,work.id,'agent','good','completed',tools,{});
    const generate = vi.fn();
    now += 61000;
    await Promise.all([1,2].map(() => processExperiences(service,user,{generate})));
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0].source_id).toBe('good');
    expect((await engine.getImpactReport(user)).outcomes).toMatchObject({approvals:1,sentBack:1,correctionSignals:1});
  });
  it('consumes fresh chat evidence through the scheduled cycle only once', async () => {
    const generate = vi.fn();
    setSkillForger(generate);
    try {
      await chat('eligible');
      now += 61000;
      await engine.autoOptimizeAll();
      now += 1000000;
      await engine.autoOptimizeAll();
      expect(generate).toHaveBeenCalledOnce();
      expect(generate.mock.calls[0][0].source_id).toBe('eligible');
      expect(generate.mock.calls[0][1]).toBe(user);
    } finally {
      setSkillForger(null);
    }
  });

  it('leaves fresh evidence queued until a skill forger is registered', async () => {
    await chat('eligible');
    now += 61000;
    await engine.autoOptimizeAll();
    expect(await service.get("SELECT 1 AS claimed FROM learning_events WHERE type='forge'")).toBeFalsy();
    const generate = vi.fn();
    setSkillForger(generate);
    try {
      now += 1000000;
      await engine.autoOptimizeAll();
      expect(generate).toHaveBeenCalledOnce();
      expect(generate.mock.calls[0][0].source_id).toBe('eligible');
    } finally {
      setSkillForger(null);
    }
  });

  it('holds while paused, skips stale goals and processes a validated goal once', async () => {
    for (const id of ['a','b']) {
      await service.run('INSERT INTO goals VALUES(?,?,?)',[id,user,id==='a'?'validated':'paused']);
      const work = await service.work(user,'goal',id,'completed');
      await recordExperience(service,user,work.id,'goal',id,'completed',[],{});
    }
    const generate = vi.fn();
    now += 61000;
    await service.setPaused(user,true);
    await processExperiences(service,user,{generate});
    expect(generate).not.toHaveBeenCalled();
    await service.setPaused(user,false);
    await processExperiences(service,user,{generate});
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0].source_id).toBe('a');
  });

  it('binds the exact version to review and restores the old one on measured regression', async () => {
    await service.run('CREATE TABLE skills(id,user_id,name,instructions,metadata,is_builtin,updated_at)');
    await service.run('CREATE TABLE skill_versions(id,skill_id,user_id,version,instructions,status,trace_analysis_summary)');
    await service.run("INSERT INTO skills VALUES('s',?,'Example','old','{}',0,NULL)",[user]);
    await service.run("INSERT INTO skill_versions VALUES('a','s',?,1,'old','active',NULL),('b','s',?,2,'new','draft',NULL)",[user,user]);
    const activate = instructions => [{tool_name:'activate_skill',status:'completed',
      output:JSON.stringify({success:true,...skillIdentity({id:'s',instructions})})}];
    for (let i=0;i<20;i++) await chat('old'+i,activate('old'));
    const spec = await skillProposal(service,user,{skillId:'s',versionId:'b'});
    const pending = await engine.submitProposal(user,spec);
    expect((await engine.maybeAutoPromote(user,pending)).state).toBe('verified');
    const promote = () => engine.promoteProposal(user,pending.id,{revision:pending.revision,candidateHash:pending.candidate_hash});
    await service.run("UPDATE skill_versions SET instructions='changed' WHERE id='b'");
    await expect(promote()).rejects.toThrow('draft_changed');
    await service.run("UPDATE skill_versions SET instructions='new' WHERE id='b'");
    await promote();
    expect((await service.get('SELECT instructions FROM skills')).instructions).toBe('new');
    for (let i=0;i<20;i++) await chat('new'+i,activate('new'),{},'failed');
    expect((await engine.canaryCheckUser(user)).reverted).toEqual([pending.id]);
    expect(await service.get('SELECT instructions,metadata FROM skills')).toEqual({instructions:'old',metadata:'{}'});
    expect(await service.all('SELECT status FROM skill_versions ORDER BY id')).toEqual([{status:'active'},{status:'draft'}]);
  });
});

it('reviews linked retries across both windows without counting other calls', async () => {
  const day = 86400000;
  const events = [];
  for (const [kind, count, recovered] of [['timeout', 31, false], ['unavailable', 30, true]]) {
    for (let i = 0; i < count + 25; i++) {
      const id = kind + i;
      const time = now - (i < count ? 14 : 3) * day;
      events.push(['e' + id, user, id, 'exposure:' + id, 'policy_exposure', kind, kind, 'failed', time, now, '{}']);
      events.push(['o' + id, user, id, 'call:' + id, 'tool_outcome', kind, null, recovered ? 'succeeded' : 'failed',
        time, now, JSON.stringify({ attempts: 2, recovered })]);
    }
  }
  await service.run(`INSERT INTO learning_events
    (id,user_id,work_id,event_key,type,trial_id,error_kind,outcome,occurred_at,recorded_at,payload_json)
    VALUES ${events.map(() => '(?,?,?,?,?,?,?,?,?,?,?)').join(',')}`, events.flat());
  expect(await reviewStrategy(service, user, now)).toMatchObject({ strategy: 'recovery_weighted', slots: 1 });
  await service.run("UPDATE learning_events SET trial_id=NULL WHERE type='tool_outcome' AND occurred_at>=?", [now - 7 * day]);
  expect(await reviewStrategy(service, user, now)).toMatchObject({ strategy: 'impact' });
});

it('adopts a recovery weighting only if it wins later at equal capacity', async () => {
  expect(await reviewStrategy(service,user,now)).toMatchObject({strategy:'impact'});
  const sample = (n,kind,time,recovered) => Array.from({length:n},(_,i)=>({
    work_id:kind+time+i,trial_id:kind,error_kind:kind,occurred_at:time,recovered,
  }));
  const train = [...sample(31,'timeout',1,false),...sample(30,'unavailable',1,true)];
  const good = [...sample(25,'timeout',3,false),...sample(25,'unavailable',3,true)];
  const review = evaluateStrategy([...train,...good],2);
  expect(review).toMatchObject({strategy:'recovery_weighted',slots:1});
  const items = ['timeout','unavailable'].map((errorKind,i)=>({errorKind,impactScore:31-i,category:'auto_policy'}));
  expect(rankRetries(items,review)[0].errorKind).toBe('unavailable');
  expect(evaluateStrategy(train,2).strategy).toBe('impact');
  expect(evaluateStrategy([...train,...good.map(r=>({...r,recovered:!r.recovered}))],2).strategy).toBe('impact');
  expect(evaluateStrategy([...train,...train.map(r=>({...r,occurred_at:3}))],2).strategy).toBe('impact');
});
