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
        $this->assertEquals(0, $item->hidden, 'A hidden item would blank the course total');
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
}
