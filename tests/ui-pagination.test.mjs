import assert from 'node:assert/strict';
import test from 'node:test';
import { TASK_MAX_OFFSET, TASK_PAGE_SIZE, fetchAllTasks } from '../public/task-pagination.js';

function fakeBoardApi(all, calls) {
  return async (path) => {
    calls.push(path);
    const url = new URL(path, 'http://board.test');
    assert.equal(url.pathname, '/api/tasks');
    const limit = Number(url.searchParams.get('limit'));
    const offset = Number(url.searchParams.get('offset'));
    assert.equal(limit, TASK_PAGE_SIZE);
    assert.ok(Number.isInteger(offset) && offset >= 0 && offset <= TASK_MAX_OFFSET, `offset ${offset} must stay within server bound`);
    return { tasks: all.slice(offset, offset + limit), count: Math.min(limit, Math.max(0, all.length - offset)) };
  };
}

test('fetchAllTasks consumes offset pages and keeps tasks appended after the first 500', async () => {
  const all = Array.from({ length: 523 }, (_, index) => ({
    id: `tsk_${String(index).padStart(4, '0')}`,
    title: `Task ${index}`,
  }));
  const calls = [];
  const tasks = await fetchAllTasks(fakeBoardApi(all, calls));
  assert.equal(tasks.length, 523);
  assert.equal(tasks[0]?.id, 'tsk_0000');
  assert.equal(tasks[499]?.id, 'tsk_0499');
  assert.equal(tasks[500]?.id, 'tsk_0500');
  assert.equal(tasks.at(-1)?.title, 'Task 522', 'newest task appended after 500 items must be returned');
  assert.deepEqual(calls, ['/api/tasks?limit=500&offset=0', '/api/tasks?limit=500&offset=500']);
});

test('fetchAllTasks handles exact page multiples and short pages without dropping or duplicating tasks', async () => {
  const exact500 = Array.from({ length: 500 }, (_, index) => ({ id: `a_${index}` }));
  const calls500 = [];
  const tasks500 = await fetchAllTasks(fakeBoardApi(exact500, calls500));
  assert.equal(tasks500.length, 500);
  assert.equal(new Set(tasks500.map((task) => task.id)).size, 500);
  assert.deepEqual(calls500, ['/api/tasks?limit=500&offset=0', '/api/tasks?limit=500&offset=500']);

  const short = Array.from({ length: 499 }, (_, index) => ({ id: `b_${index}` }));
  const callsShort = [];
  assert.equal((await fetchAllTasks(fakeBoardApi(short, callsShort))).length, 499);
  assert.deepEqual(callsShort, ['/api/tasks?limit=500&offset=0']);

  const empty = [];
  const callsEmpty = [];
  assert.deepEqual(await fetchAllTasks(fakeBoardApi(empty, callsEmpty)), []);
  assert.deepEqual(callsEmpty, ['/api/tasks?limit=500&offset=0']);

  // An error on a later page rejects instead of returning a partial list that hides newer tasks.
  const failingApi = async (path) => {
    if (path.includes('offset=500')) throw new Error('page two failed');
    return { tasks: exact500 };
  };
  await assert.rejects(() => fetchAllTasks(failingApi), /page two failed/);
});

test('fetchAllTasks respects the server offset cap (up to 100,500 tasks)', async () => {
  const total = TASK_MAX_OFFSET + TASK_PAGE_SIZE + 1;
  const all = Array.from({ length: total }, (_, index) => ({ id: `t_${index}` }));
  const calls = [];
  const tasks = await fetchAllTasks(fakeBoardApi(all, calls));
  assert.equal(tasks.length, TASK_MAX_OFFSET + TASK_PAGE_SIZE);
  assert.equal(tasks[0]?.id, 't_0');
  assert.equal(tasks.at(-1)?.id, `t_${TASK_MAX_OFFSET + TASK_PAGE_SIZE - 1}`);
  assert.equal(calls.length, TASK_MAX_OFFSET / TASK_PAGE_SIZE + 1);
  assert.equal(calls[0], '/api/tasks?limit=500&offset=0');
  assert.equal(calls.at(-1), '/api/tasks?limit=500&offset=100000');
});
