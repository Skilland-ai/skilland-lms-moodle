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

namespace mod_skilland\task;

defined('MOODLE_INTERNAL') || die();

require_once(__DIR__ . '/../../locallib.php');

/**
 * Ad-hoc task, queued by the 2026120101 upgrade, that moves every topic SCORM into the section
 * its Skilland activity owns and hides the SCORM's grade item.
 *
 * Before 1.0.0 the SCORM sat next to the activity as a stealth module, which a site without
 * "Allow stealth activities" lists to students. An activity whose move fails keeps its SCORM
 * where it was and the others go on; running the task again retries it.
 *
 * @package    mod_skilland
 * @copyright  2026 Skilland <https://skilland.ai>
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
class move_scorms_to_own_sections extends \core\task\adhoc_task {
    /**
     * Return the task name.
     *
     * @return string
     */
    public function get_name() {
        return get_string('task_move_scorms_to_own_sections', 'mod_skilland');
    }

    /**
     * Execute the task.
     */
    public function execute() {
        global $DB;

        $activities = $DB->get_records_select(
            'skilland',
            'scormcmid IS NOT NULL AND scormcmid > 0',
            null,
            'course, id',
            'id, course, scormcmid'
        );

        $moved = 0;
        foreach ($activities as $skilland) {
            if (skilland_move_scorm_to_own_section($skilland)) {
                $moved++;
            }
            skilland_hide_scorm_grade_item((int) $skilland->scormcmid);
        }
        mtrace('mod_skilland: ' . $moved . ' of ' . count($activities) . ' SCORM(s) in their own section');
    }
}
