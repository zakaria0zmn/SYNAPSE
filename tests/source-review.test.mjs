import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseDiagnostics } from '../src/projects/diagnostics.ts';
import { classifyVisualOperation, VISUAL_SIDE_EFFECTS } from '../src/visual/classification.ts';
import { detectImageMime } from '../src/visual/image-mime.ts';

test('TS error retains source location, code, and process outcome', () => {
  const r = parseDiagnostics('tsc --noEmit', 'src/widget.ts(7,3): error TS2322: Wrong type', 2);
  assert.equal(r.adapter, 'build');
  assert.equal(r.exit_code, 2);
  assert.equal(r.approximate, true);
  assert.deepEqual(r.errors[0], {
    severity: 'error', path: 'src/widget.ts', line: 7, column: 3,
    code: 'TS2322', message: 'Wrong type'
  });
});

test('Cargo diagnostics attach the source span', () => {
  const r = parseDiagnostics('cargo check', 'error[E0425]: missing value\n --> src/example.rs:11:4\n', 101);
  assert.equal(r.adapter, 'cargo');
  assert.equal(r.errors[0].path, 'src/example.rs');
  assert.equal(r.errors[0].line, 11);
  assert.equal(r.errors[0].column, 4);
  assert.equal(r.errors[0].code, 'E0425');
});

test('pytest failure and summary remain separate', () => {
  const r = parseDiagnostics('pytest', 'FAILED tests/test_widget.py::test_size - expected 3\n2 passed, 1 failed\n', 1);
  assert.equal(r.adapter, 'python');
  assert.equal(r.errors[0].code, 'test_size');
  assert.equal(r.tests.passed, 2);
  assert.equal(r.tests.failed, 1);
});

test('long logs retain a bounded parse and diagnostics are deduplicated', () => {
  const line = 'src/fixture.ts:12:9: warning TS1001: inspect value\n';
  const r = parseDiagnostics('tsc', 'a'.repeat(640 * 1024) + '\n' + line.repeat(5), 0);
  assert.equal(r.warnings.length, 1);
  assert.ok(r.notes.some(s => s.includes('final 512 KiB')));
});

test('application changes are not retried after an unknown outcome', () => {
  for (const label of VISUAL_SIDE_EFFECTS) {
    const policy = classifyVisualOperation(label);
    assert.equal(policy.side_effect, label);
    if (policy.mutates_application) {
      assert.equal(policy.retry_after_unknown, false);
      assert.equal(policy.workflow_composable, false);
    }
  }
});

test('a policy lookup cannot mutate the stored classification', () => {
  const v = classifyVisualOperation('read_only');
  assert.equal(v.retry_after_unknown, 'idempotency_key');
  v.retry_after_unknown = false;
  assert.equal(classifyVisualOperation('read_only').retry_after_unknown, 'idempotency_key');
});

test('recognizes the included PNG and JPEG by bytes', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=', 'base64');
  const artwork = readFileSync(new URL('../docs/assets/exhibition/field-record.png', import.meta.url));
  const jpg = readFileSync(new URL('../docs/assets/exhibition/directions.jpg', import.meta.url));
  assert.equal(detectImageMime(artwork), 'image/png');
  assert.equal(detectImageMime(jpg), 'image/jpeg');
  assert.equal(detectImageMime(png.subarray(0, 24)), null);
});

test('unrelated bytes and a truncated PNG are not treated as an image', () => {
  const artwork = readFileSync(new URL('../docs/assets/exhibition/field-record.png', import.meta.url));
  assert.equal(detectImageMime(artwork.subarray(0, artwork.length - 1)), null);
  assert.equal(detectImageMime(Buffer.from('synthetic document')), null);
});
