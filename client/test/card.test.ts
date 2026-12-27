// The tests of the dates of a credit card (src/card.ts): the statement dates
// and the due dates.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {
  cardStatusOf,
  dueFor,
  isStatementDate,
  statementAfter,
  statementOn,
  statementsBetween,
} from '../src/card.ts';

test("a card's dates: the due date is the first due day after the statement, in its month or the next (1a)", () => {
  const next = {statement_day: 15, due_day: 5};
  assert.equal(dueFor(next, '2026-12-15'), '2027-01-05');
  const same = {statement_day: 1, due_day: 20};
  assert.equal(dueFor(same, '2026-12-01'), '2026-12-20');
  assert.equal(
    dueFor({statement_day: 10, due_day: 10}, '2027-03-10'),
    '2027-04-10',
    "the same day is the next month's"
  );
});

test("a card's dates: a day a month lacks is its last day", () => {
  const c = {statement_day: 31, due_day: 30};
  assert.equal(statementOn(c, '2027-02-27'), '2027-01-31');
  assert.equal(statementOn(c, '2027-02-28'), '2027-02-28');
  assert.ok(
    isStatementDate(c, '2027-02-28') &&
      !isStatementDate(c, '2027-02-27') &&
      isStatementDate(c, '2027-04-30')
  );
  assert.equal(dueFor(c, '2027-01-31'), '2027-02-28', 'the 30th in February');
  assert.equal(dueFor(c, '2027-02-28'), '2027-03-30');
  assert.equal(statementAfter(c, '2027-02-28'), '2027-03-31');
});

test("a card's statements: the latest on or before a day, and those between two days", () => {
  const c = {statement_day: 15, due_day: 5};
  assert.equal(statementOn(c, '2026-12-15'), '2026-12-15');
  assert.equal(statementOn(c, '2026-12-14'), '2026-11-15');
  assert.equal(statementOn(c, '2027-01-03'), '2026-12-15', "over a year's end");
  assert.deepEqual(statementsBetween(c, '2026-10-20', '2027-01-15'), [
    '2026-11-15',
    '2026-12-15',
    '2027-01-15',
  ]);
});

test('the statements of a card: what it owed, what was paid, and the earlier ones (review C.1.14)', () => {
  const card = {
    statement_day: 10,
    due_day: 25,
    opened: '2026-01-01',
    opening: 0,
  };
  assert.deepEqual(
    cardStatusOf(
      {...card, opened: '2026-03-15'},
      [],
      () => undefined,
      '2026-03-20'
    ),
    {
      next: '2026-04-10',
    }
  );
  const flows = [
    {date: '2026-01-05', n: -300, transfer: false},
    {date: '2026-02-05', n: -200, transfer: false},
    {date: '2026-02-12', n: 100, transfer: true},
    {date: '2026-02-13', n: 50, transfer: false},
  ];
  const s = cardStatusOf(
    card,
    flows,
    d => (d === '2026-02-10' ? 20 : undefined),
    '2026-02-20'
  );
  assert.equal(s.statement, '2026-02-10');
  assert.equal(s.owed, 500);
  assert.equal(s.paid, 100, 'a refund is not a payment');
  assert.equal(s.left, 400);
  assert.equal(s.minimum, 20);
  assert.equal(s.due, '2026-02-25');
  assert.equal(s.next, '2026-03-10');
  assert.deepEqual(s.earlier, [
    {date: '2026-01-10', owed: 300, minimum: undefined, due: '2026-01-25'},
  ]);
});
