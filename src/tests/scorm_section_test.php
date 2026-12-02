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

use mod_skilland\courseformat\sectiondelegate;

defined('MOODLE_INTERNAL') || die();

require_once(__DIR__ . '/skilland_testcase.php');

/**
 * The section each Skilland activity owns for its topic SCORM.
 *
 * Every test runs with "Allow stealth activities" off, Moodle's default, where a stealth SCORM
 * would be listed to students.
 *
 * @package    mod_skilland
 * @category   test
 * @copyright  2026 Skilland
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 * @covers     \mod_skilland\courseformat\sectiondelegate
 * @covers     ::skilland_scorm_section
 * @covers     ::skilland_move_scorm_to_own_section
 * @covers     ::skilland_delete_scorm_section
 * @covers     ::skilland_hide_scorm_grade_item
 * @covers     \mod_skilland\task\move_scorms_to_own_sections
 */
final class scorm_section_test extends skilland_testcase {
    protected function setUp(): void {
        parent::setUp();
        set_config('allowstealth', 0);
    }

    /**
     * The section the activity owns, if any.
     *
     * @param \stdClass $skilland
     * @return \stdClass|null The course_sections record.
     */
    private function own_section(\stdClass $skilland): ?\stdClass {
        global $DB;

        $record = $DB->get_record('course_sections', [
            'course' => $skilland->course,
            'component' => sectiondelegate::COMPONENT,
            'itemid' => $skilland->id,
        ]);
        return $record ?: null;
    }

    /**
     * Assert a student of the course sees no SCORM on the course page or in the course index.
     *
     * @param int $courseid
     */
    private function assert_student_sees_no_scorm(int $courseid): void {
        $student = $this->enrol(get_course($courseid), 'student');
        $modinfo = get_fast_modinfo($courseid, $student->id);

        foreach ($modinfo->get_listed_section_info_all() as $section) {
            foreach ($modinfo->sections[$section->section] ?? [] as $cmid) {
                $this->assertNotSame('scorm', $modinfo->get_cm($cmid)->modname, 'A listed section holds a SCORM');
            }
        }
    }

    public function test_provision_puts_the_scorm_in_an_unlisted_section_of_its_own(): void {
        $course = $this->getDataGenerator()->create_course(['numsections' => 2]);
        $skilland = $this->create_activity($course);

        $scormcmid = $this->provision($skilland);

        $section = $this->own_section($skilland);
        $this->assertNotNull($section);
        $modinfo = get_fast_modinfo($course->id);
        $this->assertSame((int) $section->id, (int) $modinfo->get_cm($scormcmid)->section);
        $this->assertSame(1, (int) $modinfo->get_cm($scormcmid)->visible);

        $listed = array_map(fn($s) => (int) $s->id, $modinfo->get_listed_section_info_all());
        $this->assertNotContains((int) $section->id, $listed);
        $this->assert_student_sees_no_scorm($course->id);

        // The student still opens the SCORM from the player.
        $student = $this->enrol($course, 'student');
        $this->assertTrue(get_fast_modinfo($course->id, $student->id)->get_cm($scormcmid)->uservisible);
    }

    public function test_a_rebuilt_scorm_stays_in_the_same_section(): void {
        $course = $this->getDataGenerator()->create_course();
        $skilland = $this->create_activity($course);
        $this->provision($skilland);
        $section = $this->own_section($skilland);

        $this->client->merge_response('GET topics/{id}/scorm-hash', ['contentHash' => 'hash-v2']);
        $newcmid = $this->update($skilland);

        $this->assertSame((int) $section->id, (int) get_fast_modinfo($course->id)->get_cm($newcmid)->section);
        $this->assertCount(1, $this->delegated_sections($course->id));
    }

    public function test_each_activity_owns_its_section(): void {
        $course = $this->getDataGenerator()->create_course();
        $first = $this->create_activity($course);
        $second = $this->create_activity($course);

        $this->provision($first);
        $this->provision($second);

        $this->assertNotEquals($this->own_section($first)->id, $this->own_section($second)->id);
        $this->assertCount(2, $this->delegated_sections($course->id));
    }

    public function test_deleting_the_activity_deletes_its_section_and_scorm(): void {
        $course = $this->getDataGenerator()->create_course();
        $skilland = $this->create_activity($course);
        $this->provision($skilland);

        course_delete_module($skilland->cmid);
        $this->take_debugging();

        $this->assertNull($this->own_section($skilland));
        $this->assertSame([], $this->scorm_cmids($course->id));
    }

    public function test_the_upgrade_task_moves_a_stealth_scorm_into_its_section(): void {
        global $DB;

        $course = $this->getDataGenerator()->create_course();
        $skilland = $this->create_activity($course);
        $scormcmid = $this->provision($skilland);

        // A SCORM provisioned before 1.0.0 sits next to the activity, and no section exists.
        $activitysection = get_fast_modinfo($course->id)->get_cm($skilland->cmid)->get_section_info();
        moveto_module(get_coursemodule_from_id('scorm', $scormcmid), $activitysection);
        $DB->delete_records('course_sections', ['id' => $this->own_section($skilland)->id]);
        rebuild_course_cache($course->id, true);

        (new task\move_scorms_to_own_sections())->execute();
        $this->expectOutputRegex('/1 of 1 SCORM/');

        $section = $this->own_section($skilland);
        $this->assertNotNull($section);
        $scormsection = (int) $DB->get_field('course_modules', 'section', ['id' => $scormcmid]);
        $this->assertSame((int) $section->id, $scormsection);
        $this->assert_student_sees_no_scorm($course->id);
    }

    public function test_a_course_backup_restores_the_scorm_into_the_restored_activity_section(): void {
        global $DB, $USER;

        $course = $this->getDataGenerator()->create_course();
        $skilland = $this->create_activity($course);
        $this->provision($skilland);
        $downloads = count($this->client->downloads);

        $bc = new \backup_controller(
            \backup::TYPE_1COURSE,
            $course->id,
            \backup::FORMAT_MOODLE,
            \backup::INTERACTIVE_NO,
            \backup::MODE_IMPORT,
            $USER->id
        );
        $backupid = $bc->get_backupid();
        $bc->execute_plan();
        $bc->destroy();

        $newcourseid = (int) \restore_dbops::create_new_course('Restored', 'RESTORED', $course->category);
        $rc = new \restore_controller(
            $backupid,
            $newcourseid,
            \backup::INTERACTIVE_NO,
            \backup::MODE_IMPORT,
            $USER->id,
            \backup::TARGET_NEW_COURSE
        );
        $this->assertTrue($rc->execute_precheck());
        $rc->execute_plan();
        $rc->destroy();

        $restored = $DB->get_record('skilland', ['course' => $newcourseid], '*', MUST_EXIST);
        $section = $this->own_section($restored);
        $this->assertNotNull($section);
        $scormsection = (int) $DB->get_field('course_modules', 'section', ['id' => $restored->scormcmid]);
        $this->assertSame((int) $section->id, $scormsection);
        $this->assertCount(1, $this->delegated_sections($newcourseid));
        $this->assertSame($downloads, count($this->client->downloads), 'The SCORM is restored, not rebuilt');
        $this->assert_student_sees_no_scorm($newcourseid);
    }

    public function test_a_duplicated_activity_gets_its_own_section(): void {
        $course = $this->getDataGenerator()->create_course();
        $skilland = $this->create_activity($course);
        $this->provision($skilland);

        $newcm = duplicate_module($course, get_fast_modinfo($course->id)->get_cm($skilland->cmid));
        $this->take_debugging();

        $copy = (object) ['id' => $newcm->instance, 'course' => $course->id];
        $this->assertNotNull($this->own_section($copy));
        $this->assertNotEquals($this->own_section($skilland)->id, $this->own_section($copy)->id);
        $this->assert_student_sees_no_scorm($course->id);
    }

    public function test_the_scorm_grade_item_is_hidden_and_the_task_hides_old_ones(): void {
        global $CFG, $DB;
        require_once($CFG->libdir . '/gradelib.php');

        $course = $this->getDataGenerator()->create_course();
        $skilland = $this->create_activity($course);
        $scormcmid = $this->provision($skilland);
        $scormid = (int) $DB->get_field('course_modules', 'instance', ['id' => $scormcmid]);
        $conditions = [
            'courseid' => $course->id,
            'itemtype' => 'mod',
            'itemmodule' => 'scorm',
            'iteminstance' => $scormid,
            'itemnumber' => 0,
        ];

        $this->assertTrue(\grade_item::fetch($conditions)->is_hidden());

        // A SCORM provisioned before 1.0.0 shows its grade item: the upgrade task hides it.
        \grade_item::fetch($conditions)->set_hidden(0);
        (new task\move_scorms_to_own_sections())->execute();
        $this->expectOutputRegex('/SCORM/');

        $this->assertTrue(\grade_item::fetch($conditions)->is_hidden());
    }

    /**
     * Sections of a course delegated to mod_skilland.
     *
     * @param int $courseid
     * @return \stdClass[]
     */
    private function delegated_sections(int $courseid): array {
        global $DB;

        return array_values($DB->get_records('course_sections', [
            'course' => $courseid,
            'component' => sectiondelegate::COMPONENT,
        ]));
    }
}
