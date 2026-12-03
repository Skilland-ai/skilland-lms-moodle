<?php
// This file is part of Moodle - http://moodle.org/
//
// Moodle is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Moodle is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with Moodle.  If not, see <http://www.gnu.org/licenses/>.

namespace mod_skilland;

defined('MOODLE_INTERNAL') || die();

require_once(__DIR__ . '/skilland_testcase.php');

global $CFG;
require_once($CFG->libdir . '/gradelib.php');
require_once($CFG->dirroot . '/mod/scorm/lib.php');
require_once($CFG->dirroot . '/mod/scorm/locallib.php');
require_once($CFG->dirroot . '/course/modlib.php');

/**
 * The hidden topic SCORM's grade item stays out of the gradebook (SKL-1613): mod_scorm keeps one,
 * the plugin turns it into a locked GRADE_TYPE_NONE item without grades.
 *
 * @package    mod_skilland
 * @category   test
 * @copyright  2026 Skilland
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 * @covers ::skilland_detach_scorm_grade_item
 * @covers ::skilland_create_topic_scorm_module
 * @covers ::xmldb_skilland_upgrade
 * @covers \mod_skilland\observer::course_reset_ended
 */
final class scorm_grade_item_test extends skilland_testcase {
    /**
     * A course with a student and a provisioned activity.
     *
     * @return array [course, student, skilland record, scorm record, lesson rows by Skilland id]
     */
    private function provisioned(): array {
        global $DB;

        $course = $this->getDataGenerator()->create_course();
        $student = $this->enrol($course, 'student');
        $skilland = $this->create_activity($course);
        $cmid = $this->provision($skilland);
        $scormid = (int) $DB->get_field('course_modules', 'instance', ['id' => $cmid], MUST_EXIST);
        $scorm = $DB->get_record('scorm', ['id' => $scormid], '*', MUST_EXIST);
        return [$course, $student, $skilland, $scorm, $this->lessons($skilland->id)];
    }

    /**
     * The SCORM's grade item, false when it has none.
     *
     * @param \stdClass $scorm
     * @return \grade_item|false
     */
    private function grade_item(\stdClass $scorm) {
        return \grade_item::fetch(['itemtype' => 'mod', 'itemmodule' => 'scorm', 'iteminstance' => $scorm->id,
            'courseid' => $scorm->course, 'itemnumber' => 0]);
    }

    /**
     * Assert the SCORM's grade item is a locked GRADE_TYPE_NONE item without grades.
     *
     * @param \stdClass $scorm
     */
    private function assert_detached(\stdClass $scorm): void {
        global $DB;

        $item = $this->grade_item($scorm);
        $this->assertNotFalse($item, 'mod_scorm keeps a grade item for the SCORM');
        $this->assertEquals(GRADE_TYPE_NONE, $item->gradetype);
        $this->assertTrue($item->is_locked());
        $this->assertEquals(0, $item->locktime);
        $this->assertEquals(0, $item->hidden, 'The plugin converts the item, it never hides it');
        $this->assertSame(0, $DB->count_records('grade_grades', ['itemid' => $item->id]));
    }

    /**
     * Turn the SCORM's item back into the pre-1.0.1 value item (max 0) and give a learner a grade on it.
     *
     * @param \stdClass $scorm
     * @param int $userid
     * @return \grade_item
     */
    private function old_style_item(\stdClass $scorm, int $userid): \grade_item {
        global $DB;

        $item = $this->grade_item($scorm);
        $item->gradetype = GRADE_TYPE_VALUE;
        $item->grademax = 0;
        $item->grademin = 0;
        $item->locked = 0;
        $item->update();
        $grade = ['userid' => $userid, 'rawgrade' => 0];
        $result = grade_update('mod/scorm', $scorm->course, 'mod', 'scorm', $scorm->id, 0, $grade);
        $this->assertSame(GRADE_UPDATE_OK, $result);
        $this->assertSame(1, $DB->count_records('grade_grades', ['itemid' => $item->id]));
        return $item;
    }

    public function test_provisioning_leaves_a_locked_none_item_without_grades(): void {
        [, , , $scorm] = $this->provisioned();

        $this->assert_detached($scorm);
    }

    public function test_tracks_never_grade_the_scorm(): void {
        [$course, $student, , $scorm, $lessons] = $this->provisioned();

        $scoid = $lessons['lesson-1']->scoid;
        scorm_insert_track($student->id, $scorm->id, $scoid, 1, 'cmi.core.score.raw', '80');
        scorm_insert_track($student->id, $scorm->id, $scoid, 1, 'cmi.core.lesson_status', 'completed');
        $this->take_debugging();

        $this->assert_detached($scorm);
        // The lock refuses mod_scorm's own refresh, with or without grades.
        $scorm->cmidnumber = '';
        $this->assertSame(GRADE_UPDATE_ITEM_LOCKED, scorm_grade_item_update($scorm));
        $grades = [$student->id => (object) ['userid' => $student->id, 'rawgrade' => 80]];
        $this->assertSame(GRADE_UPDATE_ITEM_LOCKED, scorm_grade_item_update($scorm, $grades));
        $this->assert_detached($scorm);

        $gradebook = grade_get_grades($course->id, 'mod', 'scorm', $scorm->id, $student->id);
        foreach ($gradebook->items as $gradeinfo) {
            $this->assertNull($gradeinfo->grades[$student->id]->grade);
            $this->assertSame('-', $gradeinfo->grades[$student->id]->str_grade);
        }
    }

    public function test_the_course_total_never_depends_on_the_scorm(): void {
        [$course, , , $scorm] = $this->provisioned();
        $item = $this->grade_item($scorm);

        $courseitem = \grade_item::fetch_course_item($course->id);
        $courseitem->dependson_cache = null;
        $this->assertNotContains((int) $item->id, array_map('intval', $courseitem->depends_on()));

        $tree = \grade_category::fetch_course_tree($course->id, true);
        $ids = [];
        $walk = function (array $element) use (&$walk, &$ids): void {
            if ($element['type'] === 'item') {
                $ids[] = (int) $element['object']->id;
            }
            foreach ($element['children'] ?? [] as $child) {
                $walk($child);
            }
        };
        $walk($tree);
        $this->assertNotContains((int) $item->id, $ids, 'The gradebook tree lists no GRADE_TYPE_NONE item');
    }

    public function test_deleting_the_scorm_removes_its_grade_item(): void {
        global $DB;

        [, , $skilland, $scorm] = $this->provisioned();
        $scormcmid = (int) $DB->get_field('skilland', 'scormcmid', ['id' => $skilland->id], MUST_EXIST);

        course_delete_module($scormcmid);
        $this->take_debugging();

        $this->assertFalse($this->grade_item($scorm));
    }

    public function test_an_old_value_item_with_grades_is_converted(): void {
        [, $student, , $scorm] = $this->provisioned();
        $this->old_style_item($scorm, (int) $student->id);

        skilland_detach_scorm_grade_item($scorm);

        $this->assert_detached($scorm);
    }

    public function test_a_converted_item_is_left_alone(): void {
        global $DB;

        [, , , $scorm] = $this->provisioned();
        $item = $this->grade_item($scorm);
        $DB->set_field('grade_items', 'locked', 12345, ['id' => $item->id]);

        skilland_detach_scorm_grade_item($scorm);

        $this->assertEquals(12345, $DB->get_field('grade_items', 'locked', ['id' => $item->id]));
    }

    public function test_a_scorm_without_a_grade_item_is_a_no_op(): void {
        [, , , $scorm] = $this->provisioned();
        $this->grade_item($scorm)->delete();
        $this->take_debugging();

        skilland_detach_scorm_grade_item($scorm);

        $this->assertFalse($this->grade_item($scorm));
        $this->assertSame([], $this->take_debugging());
    }

    public function test_the_upgrade_step_converts_linked_scorms(): void {
        global $CFG;
        require_once($CFG->libdir . '/upgradelib.php');
        require_once($CFG->dirroot . '/mod/skilland/db/upgrade.php');

        [, $student, , $scorm] = $this->provisioned();
        $this->old_style_item($scorm, (int) $student->id);

        set_config('version', 2026120101, 'mod_skilland');
        $this->take_debugging();
        $this->assertTrue(\xmldb_skilland_upgrade(2026120101));
        // The step runs under the upgrade lock, where core APIs such as get_fast_modinfo() refuse to run.
        $failures = array_filter($this->take_debugging(), fn($message) => str_contains($message, 'could not') ||
            str_contains($message, 'Could not'));
        $this->assertSame([], array_values($failures));
        unset_config('upgraderunning');
        unset($CFG->upgraderunning);

        $this->assert_detached($scorm);
        $this->assertGreaterThanOrEqual(2026120300, (int) get_config('mod_skilland', 'version'));
    }


    /**
     * Run the plugin's upgrade from 1.0.0, as the upgrade does, and return the failures it logged.
     *
     * @return string[] The "could not" debugging messages.
     */
    private function run_upgrade_from_1_0_0(): array {
        global $CFG;
        require_once($CFG->libdir . '/upgradelib.php');
        require_once($CFG->dirroot . '/mod/skilland/db/upgrade.php');

        set_config('version', 2026120101, 'mod_skilland');
        $this->take_debugging();
        $this->assertTrue(\xmldb_skilland_upgrade(2026120101));
        $failures = array_filter($this->take_debugging(), fn($message) => stripos($message, 'could not') !== false);
        unset_config('upgraderunning');
        unset($CFG->upgraderunning);
        return array_values($failures);
    }

    /**
     * The scorm record behind an activity's current scormcmid.
     *
     * @param int $skillandid
     * @return \stdClass
     */
    private function linked_scorm(int $skillandid): \stdClass {
        global $DB;

        $scormcmid = (int) $DB->get_field('skilland', 'scormcmid', ['id' => $skillandid], MUST_EXIST);
        $scormid = (int) $DB->get_field('course_modules', 'instance', ['id' => $scormcmid], MUST_EXIST);
        return $DB->get_record('scorm', ['id' => $scormid], '*', MUST_EXIST);
    }

    /**
     * The user report's grade rows for a student, read as that student.
     *
     * @param \stdClass $course
     * @param \stdClass $student
     * @return array[] The gradeitems of the student's user report.
     */
    private function user_report_items(\stdClass $course, \stdClass $student): array {
        $this->setUser($student);
        $result = \gradereport_user\external\user::get_grade_items((int) $course->id, (int) $student->id);
        $result = \core_external\external_api::clean_returnvalue(
            \gradereport_user\external\user::get_grade_items_returns(),
            $result
        );
        return $result['usergrades'][0]['gradeitems'];
    }

    public function test_a_content_update_detaches_the_new_scorm_and_drops_the_old_item(): void {
        global $DB;

        [$course, $student, $skilland, $oldscorm, $lessons] = $this->provisioned();
        scorm_insert_track($student->id, $oldscorm->id, $lessons['lesson-1']->scoid, 1, 'cmi.core.score.raw', '80');
        $this->take_debugging();
        $this->client->merge_response('GET topics/{id}/scorm-hash', ['contentHash' => 'hash-v2']);

        $this->update($skilland);
        $this->take_debugging();

        $newscorm = $this->linked_scorm((int) $skilland->id);
        $this->assertNotEquals($oldscorm->id, $newscorm->id);
        $this->assert_detached($newscorm);
        $this->assertFalse($this->grade_item($oldscorm));
        $this->assertSame(1, $DB->count_records('grade_items', ['courseid' => $course->id, 'itemmodule' => 'scorm']));
    }

    public function test_editing_the_scorm_settings_keeps_its_item_out_of_the_gradebook(): void {
        global $DB;

        [$course, $student, $skilland, $scorm, $lessons] = $this->provisioned();
        scorm_insert_track($student->id, $scorm->id, $lessons['lesson-1']->scoid, 1, 'cmi.core.score.raw', '80');
        $teacher = $this->enrol($course, 'editingteacher');
        $this->take_debugging();

        // A teacher who finds the SCORM edits it like any activity and gives it a grade.
        $this->setUser($teacher);
        $scormcmid = (int) $DB->get_field('skilland', 'scormcmid', ['id' => $skilland->id], MUST_EXIST);
        [$cm, , , $data] = get_moduleinfo_data(get_coursemodule_from_id('scorm', $scormcmid), $course);
        $data->maxgrade = 100;
        $data->grademethod = GRADEHIGHEST;
        update_moduleinfo($cm, $data, $course);
        $this->take_debugging();

        $this->assertEquals(100, $DB->get_field('scorm', 'maxgrade', ['id' => $scorm->id]));
        $this->assert_detached($scorm);
    }

    /**
     * Course reset options, each of which refetches every activity's grades.
     *
     * @return array[]
     */
    public static function course_reset_provider(): array {
        return [
            'SCORM attempts only' => [['reset_scorm' => 1]],
            'SCORM attempts and gradebook grades' => [['reset_scorm' => 1, 'reset_gradebook_grades' => 1]],
            'gradebook grades only' => [['reset_gradebook_grades' => 1]],
            'gradebook items and categories' => [['reset_gradebook_items' => 1]],
            'everything' => [['reset_scorm' => 1, 'reset_gradebook_items' => 1, 'reset_gradebook_grades' => 1]],
        ];
    }

    /**
     * Every course reset variant leaves the SCORM's item a locked GRADE_TYPE_NONE item.
     *
     * @dataProvider course_reset_provider
     * @param array $options The reset form's options.
     */
    public function test_a_course_reset_keeps_the_item_out_of_the_gradebook(array $options): void {
        [$course, $student, , $scorm, $lessons] = $this->provisioned();
        scorm_insert_track($student->id, $scorm->id, $lessons['lesson-1']->scoid, 1, 'cmi.core.score.raw', '80');
        $this->take_debugging();

        reset_course_userdata((object) (['id' => $course->id] + $options));
        $this->take_debugging();

        $this->assert_detached($scorm);
    }

    public function test_the_course_total_shows_for_students_with_and_without_a_skilland_grade(): void {
        global $DB;

        $course = $this->getDataGenerator()->create_course();
        $graded = $this->enrol($course, 'student');
        $ungraded = $this->enrol($course, 'student');
        $skilland = $this->create_activity($course, ['grade' => 50]);
        $this->provision($skilland);
        $skilland = $DB->get_record('skilland', ['id' => $skilland->id], '*', MUST_EXIST);
        $scorm = $this->linked_scorm((int) $skilland->id);
        $lessons = $this->lessons((int) $skilland->id);
        // The SCORM tracks reach no grade row. The external tracking observer runs at once on
        // MariaDB but waits for the test transaction's commit on PostgreSQL, so the events are caught
        // and the lesson's progress is written explicitly on every database.
        $sink = $this->redirectEvents();
        try {
            scorm_insert_track($graded->id, $scorm->id, $lessons['lesson-1']->scoid, 1, 'cmi.core.score.raw', '80');
            scorm_insert_track($graded->id, $scorm->id, $lessons['lesson-1']->scoid, 1, 'cmi.core.lesson_status', 'passed');
        } finally {
            $sink->close();
        }
        $this->take_debugging();
        $this->generator()->create_progress(['skillandid' => $skilland->id, 'lessonid' => $lessons['lesson-1']->id,
            'userid' => $graded->id, 'status' => 'passed', 'score' => 80]);
        skilland_update_grades($skilland, (int) $graded->id);

        // Both students have a grade on another item, only one has a Skilland grade.
        $manualid = $this->getDataGenerator()->create_grade_item(['courseid' => $course->id, 'grademax' => 100])->id;
        $manual = \grade_item::fetch(['id' => $manualid]);
        $manual->update_final_grade((int) $graded->id, 40, 'test');
        $manual->update_final_grade((int) $ungraded->id, 60, 'test');
        grade_regrade_final_grades($course->id);
        $showtotals = (int) get_config('moodle', 'grade_report_user_showtotalsifcontainhidden');
        $this->assertEquals(GRADE_REPORT_HIDE_TOTAL_IF_CONTAINS_HIDDEN, $showtotals);

        $this->assertNull(skilland_get_user_grades($skilland, (int) $ungraded->id)[$ungraded->id]->rawgrade ?? null);
        foreach ([[$graded, true], [$ungraded, false]] as [$student, $hasskillandgrade]) {
            $items = $this->user_report_items($course, $student);
            $this->assertSame([], array_values(array_filter($items, fn($item) => ($item['itemmodule'] ?? '') === 'scorm')));
            $total = array_values(array_filter($items, fn($item) => $item['itemtype'] === 'course'));
            $this->assertCount(1, $total);
            $this->assertNotNull($total[0]['graderaw'], 'The course total is not blanked');
            $this->assertNotSame('-', $total[0]['gradeformatted']);
            $skillandrow = array_values(array_filter($items, fn($item) => ($item['itemmodule'] ?? '') === 'skilland'));
            $this->assertCount(1, $skillandrow);
            $this->assertSame($hasskillandgrade, $skillandrow[0]['graderaw'] !== null);
        }
    }

    public function test_the_upgrade_step_skips_links_to_a_deleted_scorm(): void {
        global $DB;

        [, $student, , $scorm] = $this->provisioned();
        $this->old_style_item($scorm, (int) $student->id);

        // One activity links a course module that no longer exists, another a SCORM whose record is gone.
        $course = $this->getDataGenerator()->create_course();
        $nocm = $this->create_activity($course);
        $DB->set_field('skilland', 'scormcmid', 999999, ['id' => $nocm->id]);
        $noscorm = $this->create_activity($course);
        $noscormcmid = $this->provision($noscorm);
        $DB->delete_records('scorm', ['id' => $DB->get_field('course_modules', 'instance', ['id' => $noscormcmid])]);

        $this->assertSame([], $this->run_upgrade_from_1_0_0());

        $this->assert_detached($scorm);
        $this->assertGreaterThanOrEqual(2026120300, (int) get_config('mod_skilland', 'version'));
    }

    public function test_the_upgrade_step_is_idempotent(): void {
        global $DB;

        [, $student, , $scorm] = $this->provisioned();
        $this->old_style_item($scorm, (int) $student->id);

        $this->assertSame([], $this->run_upgrade_from_1_0_0());
        $this->assert_detached($scorm);
        $item = $this->grade_item($scorm);
        $DB->set_field('grade_items', 'locked', 12345, ['id' => $item->id]);

        $this->assertSame([], $this->run_upgrade_from_1_0_0());

        $this->assert_detached($scorm);
        $this->assertEquals(12345, $DB->get_field('grade_items', 'locked', ['id' => $item->id]), 'The second run changes nothing');
    }

    public function test_a_failure_is_logged_and_never_thrown(): void {
        global $DB;

        // A SCORM grade item of a course that no longer exists: updating it raises while logging its event.
        $courseid = (int) $DB->get_field_sql('SELECT MAX(id) FROM {course}') + 1000;
        $DB->insert_record('grade_items', (object) ['courseid' => $courseid, 'itemtype' => 'mod', 'itemmodule' => 'scorm',
            'iteminstance' => 4242, 'itemnumber' => 0, 'itemname' => 'Orphan (SCORM)', 'gradetype' => GRADE_TYPE_VALUE,
            'grademax' => 0, 'grademin' => 0, 'locked' => 0, 'timecreated' => time(), 'timemodified' => time()]);
        $this->take_debugging();

        skilland_detach_scorm_grade_item((object) ['id' => 4242, 'course' => $courseid]);

        $errors = array_filter($this->take_debugging(), fn($message) => str_contains($message, 'Could not detach the grade item'));
        $this->assertCount(1, $errors);
    }
}
