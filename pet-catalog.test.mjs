import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupPetCatalog } from './pet-catalog.mjs';
test('reverse vitamin names bind the named salt before checking the original glyph', () => {
  const find = term => lookupPetCatalog(term, 'additive').items[0];
  assert.equal(find('维生素B1(硝酸硫胺)').record,'A0038');
  assert.equal(find('维生素B1(硝酸硫胺)').status,'format_deviation');
  assert.equal(find('维生素B₁(硝酸硫胺)').verdict,'ok');
  assert.notEqual(find('维生素B1(未知形式)').record,'A0038');
});
