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

namespace mod_skilland\courseformat;

use cm_info;
use stdClass;

/**
 * The section that holds a Skilland activity's topic SCORM.
 *
 * Each Skilland activity owns one section delegated to mod_skilland, with the activity id as
 * itemid. Moodle never lists a delegated section on the course page, in the course index or in
 * the section navigation, so the SCORM inside it stays out of sight on every site, whatever its
 * "Allow stealth activities" setting, while the Skilland player still opens it.
 *
 * Unlike a module delegate (mod_subsection), the section is not rendered inside the activity:
 * the base class keeps it always available and visible, so access to the SCORM is decided by
 * the SCORM course module alone.
 *
 * @package    mod_skilland
 * @copyright  2026 Skilland <https://skilland.ai>
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
class sectiondelegate extends \core_courseformat\sectiondelegate {
    /** Component that owns the sections. */
    public const COMPONENT = 'mod_skilland';

    /**
     * The id of the section a Skilland course module owns.
     *
     * Called by the backup plan builder, which then backs the section and its SCORM up with the
     * activity. An activity whose SCORM was never provisioned has no section: the missing record
     * is reported by the builder as a warning and the activity is backed up alone.
     *
     * @param stdClass|cm_info $cm The Skilland course module.
     * @return int The section id.
     * @throws \dml_missing_record_exception When the activity has no section.
     */
    public static function delegated_section_id(stdClass|cm_info $cm): int {
        global $DB;

        return (int) $DB->get_field('course_sections', 'id', [
            'course' => $cm->course,
            'component' => self::COMPONENT,
            'itemid' => $cm->instance,
        ], MUST_EXIST);
    }
}
