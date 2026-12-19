import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { filterCourses } = require('../../shared/dist/index.js');

const courses = [
  { platform: 'chaoxing', id: '100:200', name: '高等数学（上）', teacher: '张老师', flags: [], ref: {} },
  { platform: 'chaoxing', id: '300:400', name: '大学英语听说', teacher: '李老师', flags: [], ref: {} },
  { platform: 'yuketang', id: '500', name: 'Python 程序设计', flags: [], ref: {} },
];

test('course search matches name, teacher and id; supports multiple tokens', () => {
  assert.equal(filterCourses(courses, '').length, 3);
  assert.equal(filterCourses(courses, '   ').length, 3);
  assert.deepEqual(filterCourses(courses, '数学').map(c => c.id), ['100:200']);
  assert.deepEqual(filterCourses(courses, '李老师').map(c => c.id), ['300:400']);
  assert.deepEqual(filterCourses(courses, 'python').map(c => c.id), ['500']);
  assert.deepEqual(filterCourses(courses, '数学 张老师').map(c => c.id), ['100:200']);
  assert.deepEqual(filterCourses(courses, '数学 李老师'), []);
  assert.deepEqual(filterCourses(courses, '500').map(c => c.id), ['500']);
});
