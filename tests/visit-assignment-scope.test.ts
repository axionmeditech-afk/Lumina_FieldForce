import assert from 'node:assert/strict';
import test from 'node:test';
import {assignmentWorkspaceAllowed} from '../server/services/visit-assignment';
test('assignment access honors canonical empty/foreign access over legacy grants',()=>{
  const old={user_id:'old',company_ids_json:'["office"]'};
  for(const value of ['[]','["other"]','invalid','[1]'])assert.equal(assignmentWorkspaceAllowed([old,{user_id:'51',company_ids_json:value}],'51','office'),false);
  assert.equal(assignmentWorkspaceAllowed([old,{user_id:'51',company_ids_json:'["office","second"]'}],'51','office'),true);
});
test('assignment legacy access requires matching verified rows and never guesses missing scope',()=>{
  assert.equal(assignmentWorkspaceAllowed([],'51','office'),false);
  assert.equal(assignmentWorkspaceAllowed([{user_id:'old',company_ids_json:'["office","second"]'},{user_id:'older',company_ids_json:'["second","office"]'}],'51','office'),true);
  assert.equal(assignmentWorkspaceAllowed([{user_id:'old',company_ids_json:'["office"]'},{user_id:'older',company_ids_json:'[]'}],'51','office'),false);
});
