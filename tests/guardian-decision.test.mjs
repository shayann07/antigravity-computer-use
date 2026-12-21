import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';

// In host-managed mode the host authorizes ordinary cards, but consent to
// record a person (record_human) is theirs alone: the card is always shown,
// and the decision must say what the person chose, as on the Mac.
const guardian=fs.readFileSync(new URL('../server/native/Guardian.cs',import.meta.url),'utf8');
test('a person-only card records the person\'s decision, not host-authorized',()=>{
 assert.match(guardian,/bool personOnly=kind=="action"&&m\.ContainsKey\("action_op"\)&&Convert\.ToString\(m\["action_op"\]\)=="record_human";/);
 assert.match(guardian,/bool allowed=\(hostManaged&&!personOnly\)\|\|known;/);
 const emit=guardian.split('\n').find(line=>line.includes('decision=allowed?'));
 assert.ok(emit,'the prompt reply carries a decision');
 assert.match(emit,/decision=allowed\?\(\(hostManaged&&!personOnly\)\?"host-authorized":known\?"remembered":"allowed"\)/);
 assert.match(emit,/\(state=="stopped"\?"stopped":\(timedOut\?"timeout":"denied"\)\)/,'a timeout and a Deny keep their own words');
});
