export const TASK_PAGE_SIZE = 500;
export const TASK_MAX_OFFSET = 100000;

/**
 * Fetch every task page from the server's oldest-first list using limit/offset.
 * Consuming all pages keeps tasks appended after the first 500 visible. The
 * server caps limit at 500 and offset at 100000, so this covers up to 100,500
 * tasks; for larger boards the REST API supports narrower filters/pagination.
 */
export async function fetchAllTasks(apiGet) {
  if (typeof apiGet !== 'function') throw new TypeError('apiGet must be a function');
  const tasks = [];
  let offset = 0;
  for (;;) {
    const data = await apiGet(`/api/tasks?limit=${TASK_PAGE_SIZE}&offset=${offset}`);
    const page = Array.isArray(data?.tasks) ? data.tasks : [];
    tasks.push(...page);
    if (page.length < TASK_PAGE_SIZE) break;
    const nextOffset = offset + page.length;
    if (nextOffset > TASK_MAX_OFFSET) break;
    offset = nextOffset;
  }
  return tasks;
}
