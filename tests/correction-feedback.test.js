import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyState,apply,demoUsers} from '../shared/domain.js';
test('reason alone cannot create a correction, while a content change creates a draft awaiting route setup',()=>{
 const s=emptyState(),actor=demoUsers[0];
 const directive={id:'dir-test',kind:'rule',text:'元の指示',scope:'テスト',topics:['確認'],source:'テスト'};
 apply(s,actor,demoUsers,'import_directives',{ledger:JSON.stringify({directives:[directive]}),consent:true});
 const c=s.cards[0],before=structuredClone(c);
 const payload={id:c.id,version:c.version,text:directive.text,scope:directive.scope,keywords:directive.topics,reason:'内容を確認する'};
 assert.throws(()=>apply(s,actor,demoUsers,'correct',payload),/現在の内容と同じ/);
 assert.deepEqual(c,before);
 apply(s,actor,demoUsers,'correct',{...payload,text:'変更後の指示'});
 assert.equal(c.status,'draft');assert.deepEqual(c.route,[]);
 assert.equal(c.directive.text,'元の指示');assert.equal(c.pendingCorrection.directive.text,'変更後の指示');
});
