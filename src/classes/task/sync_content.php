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

use mod_skilland\logger;

defined('MOODLE_INTERNAL') || die();

require_once(__DIR__ . '/../../locallib.php');
require_once(__DIR__ . '/../../lib.php');

/**
 * Scheduled task to check Skilland content for activities with auto-update enabled.
 *
 * Polls the Skilland API to check if content has changed for each activity that has
 * autoupdate=1. It never imports a package itself (SKL-650): when content changed, or the
 * activity lost its SCORM, and the topic has a ready package, it records the update as
 * available (skilland.updateavailable) and notifies the course's teachers once per content hash.
 * A teacher applies it from the activity page, through the verified import path. A format-only
 * update (Skilland changed how packages are built, not the content) is recorded the same way but
 * never emails anyone (SKL-1578): the activity page offers it to the teacher.
 *
 * @package    mod_skilland
 * @copyright  2024 Skilland <https://skilland.ai>
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
class sync_content extends \core\task\scheduled_task {
    /**
     * Return the task name.
     *
     * @return string
     */
    public function get_name() {
        return get_string('task_sync_content', 'mod_skilland');
    }

    /**
     * Execute the task.
     */
    public function execute() {
        global $DB;

        logger::info('SyncContent', 'Starting auto-update content sync task');

        // Check that plugin is enabled.
        if (!skilland_is_enabled()) {
            logger::info('SyncContent', 'Plugin is disabled — skipping sync');
            return;
        }

        // Local progress backfill first: no network, so it runs whatever the API does (SKL-668).
        // A failure here must not stop the API check below.
        try {
            $this->backfill_all_progress();
        } catch (\Throwable $e) {
            logger::error('SyncContent', 'Progress backfill failed: ' . get_class($e) . ': ' . $e->getMessage());
        }

        // Check that plugin is configured.
        $config = get_config('mod_skilland');
        $nourl = mod_skilland_get_skilland_url() === '' &&
            \mod_skilland\local\skilland_url::normalise((string) ($config->frontend_url ?? '')) === '';
        if (empty($config->apikey) || empty($config->orgid) || $nourl) {
            logger::warn('SyncContent', 'Plugin not fully configured — skipping sync');
            return;
        }

        // Find all auto-update activities, including ones left without a SCORM by a failed update
        // (SKL-654): check_and_update() rebuilds them once the topic has a ready package.
        $activities = $DB->get_records_select(
            'skilland',
            'autoupdate = 1 AND skilland_topicid IS NOT NULL',
            null,
            'id ASC'
        );

        if (empty($activities)) {
            logger::info('SyncContent', 'No auto-update activities found');
            return;
        }

        logger::info('SyncContent', 'Found ' . count($activities) . ' auto-update activities to check');

        $notified = 0;
        $skipped = 0;
        $errors = 0;

        foreach ($activities as $skilland) {
            try {
                $result = $this->check_and_update($skilland);
                if ($result === 'notified') {
                    $notified++;
                } else if ($result === 'skipped') {
                    $skipped++;
                }
            } catch (\Throwable $e) {
                // A TypeError from a malformed API response must not abort the other activities.
                $errors++;
                logger::error('SyncContent', 'Error checking activity ' . $skilland->id . ': ' . get_class($e) . ': ' .
                    $e->getMessage());
            }
        }

        logger::info('SyncContent', "Sync complete: {$notified} notified, {$skipped} skipped, {$errors} errors");
    }

    /**
     * Backfill the progress store of every provisioned activity from its current SCORM tracks.
     */
    private function backfill_all_progress(): void {
        global $DB;

        $provisioned = $DB->get_records_select('skilland', 'scormcmid IS NOT NULL', null, 'id ASC');
        foreach ($provisioned as $skilland) {
            try {
                $this->backfill_progress($skilland);
            } catch (\Throwable $e) {
                logger::error('SyncContent', 'Progress backfill failed for activity ' . $skilland->id . ': ' .
                    get_class($e) . ': ' . $e->getMessage());
            }
        }
    }

    /**
     * Merge the tracks of every learner of the activity's current SCORM into the progress store and
     * recompute completion and grade for the learners whose progress changed.
     *
     * @param \stdClass $skilland The skilland activity record.
     * @return int Number of learners whose progress changed.
     */
    private function backfill_progress($skilland): int {
        if (empty($skilland->scormcmid)) {
            return 0;
        }

        $tracksbyuser = skilland_read_scorm_progress($skilland);
        if (!$tracksbyuser) {
            return 0;
        }
        $existingbyuser = skilland_get_progress_rows_by_user((int) $skilland->id);

        $changed = 0;
        foreach ($tracksbyuser as $userid => $tracks) {
            if (skilland_refresh_progress($skilland, (int) $userid, $tracks, $existingbyuser[(int) $userid] ?? [])) {
                skilland_recompute_user($skilland, (int) $userid);
                $changed++;
            }
        }
        if ($changed) {
            logger::info('SyncContent', 'Backfilled progress of ' . $changed . ' learner(s) on activity ' . $skilland->id);
        }
        return $changed;
    }

    /**
     * Check a single activity for content changes and record an available update.
     *
     * @param \stdClass $skilland The skilland activity record.
     * @return string 'notified', 'offered' (a format-only update, recorded without an email), 'pending'
     *   (already recorded for this content), 'skipped', or 'current'
     */
    private function check_and_update($skilland) {
        global $DB;

        $topicid = $skilland->skilland_topicid;

        // Cooldown: skip if synced within last 5 minutes.
        if (!empty($skilland->lastsynced) && (time() - $skilland->lastsynced) < 300) {
            logger::debug('SyncContent', 'Activity ' . $skilland->id . ' synced recently — skipping');
            return 'skipped';
        }

        // Check lockafterfirstaccess: if enabled and students have accessed, skip.
        if (!empty($skilland->lockafterfirstaccess) && !empty($skilland->scormcmid)) {
            $learnerids = skilland_learner_attempt_userids($skilland, true);
            if ($learnerids) {
                logger::debug('SyncContent', 'Activity ' . $skilland->id . ' locked by the attempt of user ' .
                    $learnerids[0]);
                logger::info('SyncContent', 'Activity ' . $skilland->id . ' locked (students have accessed) — skipping');
                return 'skipped';
            }
        }

        // Query Skilland API for current content hash.
        $hashinfo = mod_skilland_check_topic_snapshot($topicid, (string) ($skilland->snapshotid ?? ''));

        if ($hashinfo === null) {
            logger::warn('SyncContent', 'Could not get hash info for topic ' . $topicid);
            return 'skipped';
        }

        // Never build from a topic with no package yet, or whose package is still being
        // regenerated for newer content (SKL-654).
        if (empty($hashinfo['hasPackage'])) {
            logger::info('SyncContent', 'Topic ' . $topicid . ' has no SCORM package yet — skipping activity ' .
                $skilland->id);
            return 'skipped';
        }
        if (!empty($hashinfo['isStale'])) {
            logger::info('SyncContent', 'Package of topic ' . $topicid . ' is stale — skipping activity ' .
                $skilland->id . ' until it is regenerated');
            return 'skipped';
        }

        // Compare with stored snapshot.
        $currenthash = $skilland->snapshotid ?? '';
        $remotehash = $hashinfo['contentHash'] ?? '';

        // Migration for activities provisioned before snapshotid was stored (SKL-649): an empty
        // stored hash on an already-provisioned activity means "unknown", not "changed". Record
        // the current remote hash once, without re-provisioning, so the next run compares
        // correctly instead of destroying student progress on a false positive.
        if (empty($currenthash) && !empty($skilland->scormcmid)) {
            $DB->update_record('skilland', (object) [
                'id' => $skilland->id,
                'snapshotid' => $remotehash,
                'snapshotcreatedat' => !empty($hashinfo['generatedAt'])
                    ? skilland_parse_timestamp($hashinfo['generatedAt'])
                    : time(),
                'lastsynced' => time(),
            ]);
            logger::info('SyncContent', 'Activity ' . $skilland->id .
                ' had no stored hash — recording current hash without re-provisioning (migration)');
            return 'current';
        }

        // An activity without a SCORM is never "current", whatever hash it still carries.
        if (!empty($skilland->scormcmid) && !empty($currenthash) && $currenthash === $remotehash) {
            // Content hasn't changed — update lastsynced and move on.
            $DB->set_field('skilland', 'lastsynced', time(), ['id' => $skilland->id]);
            logger::debug('SyncContent', 'Activity ' . $skilland->id . ' is current (hash: ' . $currenthash . ')');
            return 'current';
        }

        // Content has changed: never import from cron (SKL-650). Record the update once per
        // content hash and tell the teachers, who apply it from the activity page.
        if (($skilland->updateavailable ?? '') === $remotehash) {
            $DB->set_field('skilland', 'lastsynced', time(), ['id' => $skilland->id]);
            logger::debug('SyncContent', 'Activity ' . $skilland->id . ' already has update ' . $remotehash .
                ' waiting for a teacher');
            return 'pending';
        }

        // Only the package format moved: record it for the activity page, but email no one, or a
        // renderer fix in Skilland would mail every teacher of every activity at once (SKL-1578).
        if (!empty($hashinfo['formatUpdate']) && !empty($skilland->scormcmid)) {
            $DB->update_record('skilland', (object) [
                'id' => $skilland->id,
                'updateavailable' => $remotehash,
                'lastsynced' => time(),
            ]);
            logger::info('SyncContent', 'Package format changed for activity ' . $skilland->id .
                ' (old: ' . $currenthash . ', new: ' . $remotehash . ') — offered on the activity page, teachers not notified');
            return 'offered';
        }

        logger::info('SyncContent', 'Content changed for activity ' . $skilland->id .
            ' (old: ' . $currenthash . ', new: ' . $remotehash . ') — notifying teachers');

        $cm = get_coursemodule_from_instance('skilland', $skilland->id, 0, false, MUST_EXIST);
        $course = get_course($cm->course);

        $DB->update_record('skilland', (object) [
            'id' => $skilland->id,
            'updateavailable' => $remotehash,
            'lastsynced' => time(),
        ]);
        $sent = \core\di::get(\mod_skilland\local\update_notifier::class)->notify($skilland, $cm, $course);

        logger::info('SyncContent', 'Activity ' . $skilland->id . ': update available, ' . $sent . ' teacher(s) notified');

        return 'notified';
    }
}
