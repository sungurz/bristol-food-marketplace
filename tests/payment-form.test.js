import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const form = JSON.parse(readFileSync(new URL('../forms/form_2.form', import.meta.url), 'utf8'));

test('the payment form requires cardholder name, card number, expiry and security code', () => {
  const details = form.components.find(component => component.label === 'Card details');
  assert.equal(details?.type, 'group', 'Expected a visible Card details group in the payment form');
  assert.equal(details.path, 'demoCardDetails');
  assert.deepEqual(details.components.map(field => [field.key, field.type, field.validate.required]), [
    ['cardholderName', 'textfield', true],
    ['cardNumber', 'textfield', true],
    ['expiryDate', 'textfield', true],
    ['securityCode', 'textfield', true],
  ]);
});

test('the demo fields reject unsupported card numbers and malformed expiry or security code', () => {
  const details = form.components.find(component => component.label === 'Card details');
  assert.ok(details, 'Expected the Card details group');
  const pattern = key => new RegExp(details.components.find(field => field.key === key).validate.pattern);

  assert.match('4111 1111 1111 1111', pattern('cardNumber'));
  assert.match('4111111111111111', pattern('cardNumber'));
  assert.doesNotMatch('4000 0000 0000 0002', pattern('cardNumber'));
  assert.match('12/34', pattern('expiryDate'));
  assert.doesNotMatch('13/34', pattern('expiryDate'));
  assert.doesNotMatch('12/2034', pattern('expiryDate'));
  assert.match('123', pattern('securityCode'));
  assert.doesNotMatch('12A', pattern('securityCode'));
  assert.doesNotMatch('1234', pattern('securityCode'));
});
