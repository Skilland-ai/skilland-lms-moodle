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

/**
 * Activity settings form for mod_skilland (mod_form.php).
 *
 * Populates the topic select and the lesson checkboxes from the Skilland API through
 * Moodle web services, keeps the lesson selection per topic in the selected_lessons
 * hidden field, fills Name/Description from the picked topic and offers the
 * "Update from Skilland" action. When the course has no Skilland Course ID mapped it
 * only hides the form around the warning PHP renders.
 *
 * @module     mod_skilland/mod_form
 * @copyright  2024 Skilland <https://skilland.ai>
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

define(['core/ajax', 'core/log', 'core/notification', 'core/str'], function(Ajax, Log, Notification, Str) {

    /** @var {boolean} debug Whether debug logging is enabled (the plugin's devmode setting) */
    var debug = false;

    // The core/str module fills {$a} with String.replace, which reads "$&" or "$'" in the value as a pattern,
    // so runtime values go in through these placeholders and a literal split/join instead (fillIn()).
    /** @var {string} datePlaceholder Stands for a lesson's formatted update date in updated_on */
    var datePlaceholder = '__SKILLAND_DATE__';
    /** @var {string} errorPlaceholder Stands for the error text in error_fetch_topics_detail */
    var errorPlaceholder = '__SKILLAND_ERROR__';
    /** @var {string} settingPlaceholder Stands for the "Lock after first access" label in its hint */
    var settingPlaceholder = '__SKILLAND_SETTING__';

    /**
     * Every string the form's script shows, loaded once through core/str before any handler is bound.
     * The two "_students" variants take the student count as their {$a}; updated_on,
     * error_fetch_topics_detail and lockafterfirstaccess_hint get a placeholder that fillIn() swaps
     * for the runtime value.
     *
     * @param {number} studentCount Students with progress on the saved topic
     * @return {Object[]}
     */
    function stringRequests(studentCount) {
        return [
            {key: 'loading', component: 'mod_skilland'},
            {key: 'error_fetch_topics', component: 'mod_skilland'},
            {key: 'error_fetch_topics_detail', component: 'mod_skilland', param: errorPlaceholder},
            {key: 'select_topic', component: 'mod_skilland'},
            {key: 'no_topics_available', component: 'mod_skilland'},
            {key: 'no_lessons_found', component: 'mod_skilland'},
            {key: 'current_topic_unavailable', component: 'mod_skilland'},
            {key: 'topic_no_longer_available', component: 'mod_skilland'},
            {key: 'topic_no_longer_available_warning', component: 'mod_skilland'},
            {key: 'retry', component: 'mod_skilland'},
            {key: 'missing_lessons_warning', component: 'mod_skilland'},
            {key: 'remove_from_activity', component: 'mod_skilland'},
            {key: 'new_content_available', component: 'mod_skilland'},
            {key: 'format_update_note', component: 'mod_skilland'},
            {key: 'updated_on', component: 'mod_skilland', param: datePlaceholder},
            {key: 'update_confirm_title', component: 'mod_skilland'},
            {key: 'update_confirm_message', component: 'mod_skilland'},
            {key: 'update_confirm_message_students', component: 'mod_skilland', param: studentCount},
            {key: 'update_success', component: 'mod_skilland'},
            {key: 'update_error', component: 'mod_skilland'},
            {key: 'topic_change_confirm_title', component: 'mod_skilland'},
            {key: 'topic_change_confirm', component: 'mod_skilland'},
            {key: 'topic_change_confirm_students', component: 'mod_skilland', param: studentCount},
            {key: 'destructive_confirm_action', component: 'mod_skilland'},
            {key: 'lockafterfirstaccess', component: 'mod_skilland'},
            {key: 'lockafterfirstaccess_hint', component: 'mod_skilland', param: settingPlaceholder},
            {key: 'yes', component: 'core'},
            {key: 'no', component: 'core'}
        ];
    }

    /**
     * Log a debug message through core/log, only when the plugin's devmode setting is on.
     */
    function log() {
        if (debug && window.console) {
            Log.debug.apply(Log, arguments);
        }
    }

    /**
     * Escape a value for use as HTML (notifications render their text as HTML).
     *
     * @param {*} str The value to escape
     * @returns {string} The HTML-escaped text
     */
    function escapeHtml(str) {
        return String(str === undefined || str === null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    /**
     * Replace the lessons container's content with an error message.
     *
     * @param {HTMLElement} container The lessons container
     * @param {string} message The error text
     */
    function showLessonsError(container, message) {
        container.innerHTML = '';
        var errorSpan = document.createElement('span');
        errorSpan.className = 'text-danger';
        errorSpan.textContent = message;
        container.appendChild(errorSpan);
    }

    /**
     * Put a runtime value where core/str left a placeholder, literally (no replacement patterns).
     *
     * @param {string} text String fetched with the placeholder as its {$a}
     * @param {string} placeholder
     * @param {*} value
     * @return {string}
     */
    function fillIn(text, placeholder, value) {
        return String(text).split(placeholder).join(String(value));
    }

    /**
     * Runs fn once the DOM is ready.
     *
     * @param {Function} fn
     */
    function whenReady(fn) {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', fn);
        } else {
            setTimeout(fn, 100);
        }
    }

    /**
     * No Skilland Course ID on the course: hide every form item and header around the warning.
     * styles.css hides the headers without JS too; this also hides the remaining items.
     */
    function hideUnmappedFormFields() {
        var form = document.querySelector('form.mform');
        if (form) {
            var items = form.querySelectorAll('.fitem');
            items.forEach(function(item) {
                if (!item.querySelector('.alert-warning')) {
                    item.style.display = 'none';
                }
            });
            var headerSelectors = [
                '.fheader',
                '.fitem_fheader',
                '[class*="fheader"]',
                '[id^="id_"][id$="header"]',
                'h3',
                'h4'
            ];
            headerSelectors.forEach(function(selector) {
                try {
                    var headers = form.querySelectorAll(selector);
                    headers.forEach(function(header) {
                        if (!header.closest('.alert-warning')) {
                            header.style.display = 'none';
                        }
                    });
                } catch (e) {
                    // Ignore selector errors
                }
            });
            var collapsed = form.querySelectorAll('.collapsible-actions, .collapsed, [class*="collapsible"]');
            collapsed.forEach(function(collapsed) {
                collapsed.style.display = 'none';
            });
        }
    }

    /**
     * Reads the DB-saved lesson selection PHP renders as a JSON data attribute (too large for
     * js_call_amd's arguments on a long topic).
     *
     * @param {string} elementId
     * @return {Object|Array}
     */
    function readCurrentSelectedLessons(elementId) {
        var holder = elementId ? document.getElementById(elementId) : null;
        if (!holder) {
            return {};
        }
        try {
            var parsed = JSON.parse(holder.getAttribute('data-lessons') || '{}');
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (e) {
            return {};
        }
    }

    /**
     * The activity form proper, run once the strings are available.
     *
     * @param {Object} config See init()
     * @param {Object} strings String values by key
     */
    function initActivityForm(config, strings) {
        var skillandCourseId = config.skillandcourseid;
        var moodleCourseId = config.moodlecourseid;
        var currentTopicId = config.currenttopicid || '';
        var currentSelectedLessons = readCurrentSelectedLessons(config.currentlessonsid);
        var selectionsByTopic = {}; // Ticked lessons per topic ID, restored when the topic is shown again.
        var missingLessonsByTopic = {}; // Per topic ID: DB-saved lessons the API no longer lists, pending an explicit Remove.
        var renderedTopicId = null; // Topic whose lessons are rendered as checkboxes, null while loading.
        var activeTopicId = null; // Topic last picked in the dropdown (SKL-655 reuses it as the previous value).
        var hasScorm = !!config.hasscorm; // The activity has a provisioned SCORM (SKL-655).
        var confirmedTopicId = null; // Topic the teacher just confirmed leaving the saved topic for.
        // Destructive-confirmation copy (SKL-697): a clear action label and the count of students
        // who would lose progress, only when there is anything to lose.
        var studentAttemptCount = parseInt(config.studentattemptcount, 10) || 0;
        var lockAfterFirstAccessHint = fillIn(strings.lockafterfirstaccess_hint, settingPlaceholder,
            strings.lockafterfirstaccess);
        var topicChangeConfirmTitle = strings.topic_change_confirm_title;
        var topicChangeConfirmMessage = (studentAttemptCount > 0 ?
            strings.topic_change_confirm_students : strings.topic_change_confirm) + ' ' + lockAfterFirstAccessHint;
        var topicChangeConfirmActionLabel = studentAttemptCount > 0 ? strings.destructive_confirm_action : strings.yes;
        var lessonsRequestSeq = 0; // Bumped per lessons request; a response with an older token is dropped.
        var topicsMap = {}; // Store full topic objects by ID
        var editLinkHtml = config.editlinkhtml;
        var ssoRedirectUrl = config.ssourl;

        log('Skilland: Initialising form with currentTopicId:', currentTopicId);
        log('Skilland: currentSelectedLessons:', currentSelectedLessons);
        initTopicSelect();

        /**
         * Find or create the selected_lessons and skilland_topicid_saved hidden inputs, and take the
         * saved topic ID from the latter when the config carries none.
         *
         * @param {HTMLSelectElement} topicSelect The topic dropdown
         * @returns {Object} The selectedLessonsInput and savedTopicInput elements, and
         *                   selectedLessonsInputCreated (true when the former was created here)
         */
        function ensureHiddenInputs(topicSelect) {
            var selectedLessonsInput = document.getElementById('id_selected_lessons');

            // Ensure hidden fields exist (Moodle sometimes doesn't add IDs to hidden elements)
            var selectedLessonsInputCreated = false;
            if (!selectedLessonsInput && topicSelect.form) {
                selectedLessonsInputCreated = true;
                selectedLessonsInput = document.createElement('input');
                selectedLessonsInput.type = 'hidden';
                selectedLessonsInput.name = 'selected_lessons';
                selectedLessonsInput.id = 'id_selected_lessons';
                selectedLessonsInput.value = '{}';
                topicSelect.form.appendChild(selectedLessonsInput);
                log('Skilland: Created selected_lessons hidden input');
            }

            // Find or create the saved topic ID hidden field
            var savedTopicInput = document.getElementById('id_skilland_topicid_saved');
            if (!savedTopicInput) {
                // Try finding by name attribute
                savedTopicInput = topicSelect.form.querySelector('input[name="skilland_topicid_saved"]');
            }
            if (!savedTopicInput && topicSelect.form) {
                savedTopicInput = document.createElement('input');
                savedTopicInput.type = 'hidden';
                savedTopicInput.name = 'skilland_topicid_saved';
                savedTopicInput.id = 'id_skilland_topicid_saved';
                savedTopicInput.value = currentTopicId || '';
                topicSelect.form.appendChild(savedTopicInput);
                log('Skilland: Created skilland_topicid_saved hidden input with value:', savedTopicInput.value);
            }

            if (!currentTopicId && savedTopicInput && savedTopicInput.value) {
                currentTopicId = savedTopicInput.value;
                log('Skilland: Restored currentTopicId from savedTopicInput:', currentTopicId);
            }

            return {
                selectedLessonsInput: selectedLessonsInput,
                selectedLessonsInputCreated: selectedLessonsInputCreated,
                savedTopicInput: savedTopicInput
            };
        }

        /**
         * Wire up the topic dropdown, the lessons list and the Update button, then fetch the topics.
         */
        function initTopicSelect() {
            var topicSelect = document.getElementById('id_skilland_topicid');
            var lessonsContainer = document.getElementById('id_lessons_container');

            if (!topicSelect) {
                log('Skilland: Topic select field not found');
                return;
            }

            var hiddenInputs = ensureHiddenInputs(topicSelect);
            var selectedLessonsInput = hiddenInputs.selectedLessonsInput;
            var selectedLessonsInputCreated = hiddenInputs.selectedLessonsInputCreated;
            var savedTopicInput = hiddenInputs.savedTopicInput;

            var loadingText = strings.loading;
            var errorText = strings.error_fetch_topics;
            var selectTopicText = strings.select_topic;
            var noTopicsText = strings.no_topics_available;
            var noLessonsText = strings.no_lessons_found;
            var currentTopicUnavailableText = strings.current_topic_unavailable;
            var topicNoLongerAvailableText = strings.topic_no_longer_available;
            var topicNoLongerAvailableWarning = strings.topic_no_longer_available_warning;
            var retryText = strings.retry;
            var missingLessonsWarningText = strings.missing_lessons_warning;
            var removeMissingLessonText = strings.remove_from_activity;
            var newContentAvailableText = strings.new_content_available;
            var formatUpdateNoteText = strings.format_update_note;
            var updateConfirmTitle = strings.update_confirm_title;
            var updateConfirmMessage = (studentAttemptCount > 0 ?
                strings.update_confirm_message_students : strings.update_confirm_message) + ' ' + lockAfterFirstAccessHint;
            var updateConfirmActionLabel = studentAttemptCount > 0 ? strings.destructive_confirm_action : strings.yes;
            var updateSuccessText = strings.update_success;
            var updateErrorText = strings.update_error;
            var skillandInstanceId = config.skillandinstanceid || 0;
            var cmId = config.cmid || 0;

            // Seed the saved topic's selection: the form's own value when it belongs to that topic
            // (a redisplay after a validation error carries the posted value), else the DB rows.
            if (currentTopicId) {
                var seededSelection = null;
                if (!selectedLessonsInputCreated && savedTopicInput && String(savedTopicInput.value) === String(currentTopicId)) {
                    seededSelection = parseSelectedLessons(selectedLessonsInput.value);
                }
                if (seededSelection === null) {
                    seededSelection = Array.isArray(currentSelectedLessons) ? {} : currentSelectedLessons;
                }
                selectionsByTopic[currentTopicId] = seededSelection;
            }

            /**
             * Parse a selected_lessons value into its lessons object.
             *
             * @param {string} raw The hidden input's JSON value
             * @returns {Object|null} The lessons keyed by ID, or null when the value is not a JSON object
             */
            function parseSelectedLessons(raw) {
                if (typeof raw !== 'string' || raw.indexOf('{') !== 0) {
                    return null;
                }
                try {
                    var parsed = JSON.parse(raw);
                    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
                } catch (e) {
                    return null;
                }
            }

            /**
             * Mark the lessons list busy or idle, disabling the selection and submit buttons meanwhile.
             *
             * @param {boolean} loading Whether a lessons request is in flight
             */
            function setLessonsLoading(loading) {
                if (lessonsContainer) {
                    if (loading) {
                        lessonsContainer.setAttribute('aria-busy', 'true');
                        lessonsContainer.classList.add('skilland-lessons-loading');
                    } else {
                        lessonsContainer.removeAttribute('aria-busy');
                        lessonsContainer.classList.remove('skilland-lessons-loading');
                    }
                }
                ['skilland-select-all', 'skilland-select-none', 'id_submitbutton', 'id_submitbutton2'].forEach(function(id) {
                    var control = document.getElementById(id);
                    if (control) {
                        control.disabled = loading;
                    }
                });
            }

            // Set initial loading state.
            topicSelect.innerHTML = '<option value="">' + escapeHtml(loadingText) + '</option>';
            topicSelect.disabled = true;

            // Set up update button click handler
            var updateBtn = document.getElementById('skilland-update-btn');
            var updateLoading = document.getElementById('skilland-update-loading');

            if (updateBtn && skillandInstanceId && cmId) {
                updateBtn.disabled = false;
                updateBtn.addEventListener('click', function() {
                    // Show confirmation dialog using Moodle's notification module, styled as a
                    // destructive action when it will actually delete student progress (SKL-697).
                    Notification.confirm(
                        updateConfirmTitle,
                        updateConfirmMessage,
                        updateConfirmActionLabel,
                        strings.no,
                        function() {
                            // User confirmed - perform the update
                            performUpdate();
                        }
                    ).then(function(modal) {
                        if (modal && typeof modal.getRoot === 'function') {
                            modal.getRoot().find('[data-action="save"]')
                                .removeClass('btn-primary btn-outline-danger')
                                .addClass('btn-danger');
                        }
                        return modal;
                    }).catch(function() {
                        // Notification.confirm already reports its own failures.
                    });
                });
            }

            // The lesson timestamps cannot show a change to the package format Skilland builds
            // (SKL-1578): ask the same snapshot check as the activity page's banner. 'format' or
            // 'content' while the saved topic has an update to offer, null otherwise.
            var snapshotOffer = null;
            var lessonsHaveNewContent = false;
            if (updateBtn && skillandInstanceId && cmId && hasScorm && currentTopicId) {
                Ajax.call([{
                    methodname: 'mod_skilland_check_topic_snapshot',
                    args: {
                        skillandid: skillandInstanceId
                    }
                }])[0].then(function(response) {
                    if (response && !response.error) {
                        if (response.formatupdate) {
                            snapshotOffer = 'format';
                        } else if (response.isstale) {
                            snapshotOffer = 'content';
                        }
                        refreshUpdateContainer(renderedTopicId);
                    }
                    return response;
                }).catch(function() {
                    // A background check: the lesson timestamps still drive the button.
                });
            }

            /**
             * Show the Update button when a lesson has newer content or the snapshot check offers
             * an update for the saved topic, with a note when only the package format changed.
             *
             * @param {string|null} topicId The topic whose lessons are rendered, null while loading.
             */
            function refreshUpdateContainer(topicId) {
                var updateContainer = document.getElementById('skilland-update-container');
                if (!updateContainer) {
                    return;
                }
                var onSavedTopic = topicId !== null && String(topicId) === String(currentTopicId);
                var show = lessonsHaveNewContent || (onSavedTopic && snapshotOffer !== null);
                if (show) {
                    updateContainer.classList.remove('d-none');
                } else {
                    updateContainer.classList.add('d-none');
                }

                var showNote = show && !lessonsHaveNewContent && snapshotOffer === 'format';
                var note = document.getElementById('skilland-format-update-note');
                if (showNote && !note) {
                    note = document.createElement('div');
                    note.id = 'skilland-format-update-note';
                    note.className = 'skilland-format-update-note small text-muted mt-1';
                    note.textContent = formatUpdateNoteText;
                    updateContainer.appendChild(note);
                }
                if (note) {
                    if (showNote) {
                        note.classList.remove('d-none');
                    } else {
                        note.classList.add('d-none');
                    }
                }
            }

            /**
             * Update the activity's SCORM from Skilland and reload the page on success.
             */
            function performUpdate() {
                if (!updateBtn || !updateLoading) {
                    return;
                }

                // Show loading state
                updateBtn.classList.add('d-none');
                updateLoading.classList.remove('d-none');

                Ajax.call([{
                    methodname: 'mod_skilland_update_topic_scorm_ajax',
                    args: {
                        skillandid: skillandInstanceId,
                        cmid: cmId
                    }
                }])[0].then(function(response) {
                    if (response.error) {
                        Notification.addNotification({
                            message: escapeHtml(updateErrorText + ': ' + response.error),
                            type: 'error'
                        });
                        // Reset button state
                        updateBtn.classList.remove('d-none');
                        updateLoading.classList.add('d-none');
                    } else {
                        Notification.addNotification({
                            message: updateSuccessText,
                            type: 'success'
                        });
                        // Reload the page to reflect the updated content
                        window.location.reload();
                    }
                    return response;
                }).catch(function(error) {
                    Notification.addNotification({
                        message: escapeHtml(updateErrorText + ': ' + error.message),
                        type: 'error'
                    });
                    // Reset button state
                    updateBtn.classList.remove('d-none');
                    updateLoading.classList.add('d-none');
                });
            }

            // Handle topic selection change
            topicSelect.addEventListener('change', function() {
                var topicId = this.value;
                // Leaving the saved topic of a provisioned activity replaces its SCORM (SKL-655):
                // confirm first. Cancel restores the select and changes nothing else.
                if (hasScorm && activeTopicId !== null && String(activeTopicId) === String(currentTopicId) &&
                        String(topicId) !== String(currentTopicId) && confirmedTopicId !== topicId) {
                    var previousTopicId = activeTopicId;
                    topicSelect.value = previousTopicId;
                    Notification.confirm(
                        topicChangeConfirmTitle,
                        topicChangeConfirmMessage,
                        topicChangeConfirmActionLabel,
                        strings.no,
                        function() {
                            confirmedTopicId = topicId;
                            topicSelect.value = topicId;
                            topicSelect.dispatchEvent(new Event('change', {bubbles: true}));
                        },
                        function() {
                            topicSelect.value = previousTopicId;
                        }
                    ).then(function(modal) {
                        if (modal && typeof modal.getRoot === 'function') {
                            modal.getRoot().find('[data-action="save"]')
                                .removeClass('btn-primary btn-outline-danger')
                                .addClass('btn-danger');
                        }
                        return modal;
                    }).catch(function() {
                        // Notification.confirm already reports its own failures.
                    });
                    return;
                }
                selectTopic(topicId, {userChange: true});
            });

            /**
             * Apply a topic choice. A user change also refills Name and Description; restoring the saved
             * topic on load only syncs the order index, lessons and Edit button, so opening Edit settings
             * and saving never rewrites what the teacher already has.
             *
             * @param {string} topicId The chosen topic ID ('' for none)
             * @param {Object} [options] Options
             * @param {boolean} [options.userChange] Whether the teacher picked the topic in the dropdown
             */
            function selectTopic(topicId, options) {
                var userChange = !!(options && options.userChange);
                confirmedTopicId = null;
                if (savedTopicInput) {
                    savedTopicInput.value = topicId;
                    log('Skilland: Updated savedTopicInput to:', topicId);
                } else {
                    log('Skilland: savedTopicInput not found, cannot save topic ID');
                }
                if (topicId && topicsMap[topicId]) {
                    var topic = topicsMap[topicId];
                    log('Skilland: Topic selected', topicId);

                    // Update topic order index hidden field.
                    var topicOrderInput = document.getElementById('id_topic_orderindex') ||
                                          topicSelect.form.querySelector('input[name="topic_orderindex"]');
                    if (topicOrderInput) {
                        topicOrderInput.value = topic.orderIndex || 1;
                        log('Skilland: Updated topic_orderindex to:', topicOrderInput.value);
                    }

                    // Keep the rendered topic's ticks for a later visit. The synthetic change of the
                    // initial load has nothing rendered yet, so it never overwrites the seed.
                    if (renderedTopicId !== null) {
                        updateSelectedState();
                    }
                    selectedLessonsInput.value = '{}';
                    renderedTopicId = null;
                    activeTopicId = topicId;

                    if (userChange) {
                        updateFormFields(topic);
                    } else {
                        updateEditButton(topic);
                        lastAutoName = topicLabel(topic);
                    }
                    fetchLessons(topicId);
                } else {
                    if (renderedTopicId !== null) {
                        updateSelectedState();
                    }
                    lessonsRequestSeq++;
                    selectedLessonsInput.value = '{}';
                    renderedTopicId = null;
                    activeTopicId = topicId || null;
                    setLessonsLoading(false);
                    lessonsContainer.innerHTML = '';
                }
            }

            /**
             * Format a lesson's update time as the "Updated on" line.
             *
             * @param {string|number} value An ISO 8601 date or Unix timestamp in seconds
             * @returns {string} The formatted line, or '' when the value is missing or invalid
             */
            function formatUpdatedAt(value) {
                if (!value) {
                    return '';
                }
                var date = new Date(value);
                if (isNaN(date.getTime())) {
                    var timestamp = parseInt(value, 10);
                    if (!isNaN(timestamp)) {
                        date = new Date(timestamp * 1000);
                    }
                }
                if (isNaN(date.getTime())) {
                    return '';
                }
                return fillIn(strings.updated_on, datePlaceholder, date.toLocaleString());
            }

            /**
             * Parse an ISO 8601 date or Unix timestamp (seconds or milliseconds) into milliseconds.
             *
             * @param {string|number} value The value to parse
             * @returns {number|null} Milliseconds since the epoch, or null when it cannot be parsed
             */
            function parseTimestamp(value) {
                if (!value) {
                    return null;
                }
                // If it's already a number, treat as Unix seconds
                if (typeof value === 'number') {
                    if (value < 10000000000) {
                        return value * 1000;
                    }
                    return value;
                }
                // Try parsing as ISO8601 date string
                var date = new Date(value);
                if (!isNaN(date.getTime())) {
                    return date.getTime();
                }
                // Try parsing as numeric string (Unix timestamp)
                var timestamp = parseInt(value, 10);
                if (!isNaN(timestamp)) {
                    if (timestamp < 10000000000) {
                        return timestamp * 1000;
                    }
                    return timestamp;
                }
                return null;
            }

            /**
             * Whether Skilland has a newer version of a lesson than the one stored for the activity.
             *
             * @param {string|number} skillandUpdatedAt The lesson's update time in Skilland
             * @param {string|number} storedUpdatedAt The update time stored for the activity
             * @returns {boolean} True when Skilland's version is more than a second newer
             */
            function hasNewerContent(skillandUpdatedAt, storedUpdatedAt) {
                var skillandTs = parseTimestamp(skillandUpdatedAt);
                var storedTs = parseTimestamp(storedUpdatedAt);
                if (skillandTs === null || storedTs === null) {
                    return false;
                }
                // Add 1 second tolerance to account for millisecond truncation when storing
                var toleranceMs = 1000;
                return skillandTs > (storedTs + toleranceMs);
            }

            // Name this form last generated for a topic; a Name that differs was typed by the teacher.
            var lastAutoName = null;

            /**
             * Build a topic's "T{n} - name" label.
             *
             * @param {Object} topic The topic
             * @returns {string} The label
             */
            function topicLabel(topic) {
                return 'T' + (topic.orderIndex || 1) + ' - ' + topic.name;
            }

            /**
             * Fill Name and Description from a newly picked topic, unless the teacher edited them.
             *
             * @param {Object} topic The topic
             */
            function updateFormFields(topic) {
                // Update Name with topic label (T1, T2, etc.)
                var nameField = document.getElementById('id_name');
                if (nameField && (!nameField.value || nameField.value === lastAutoName)) {
                    nameField.value = topicLabel(topic);
                    lastAutoName = nameField.value;
                }
                // Update Edit in Skilland button
                updateEditButton(topic);

                // Update Description (Intro). Moodle renders the intro as an editor
                // on the textarea #id_introeditor (TinyMCE or Atto), not #id_intro.
                setIntroDescription(topic.description || '');
            }

            // HTML this form last wrote into the intro, so a teacher edit is never clobbered.
            var lastAutoIntroHtml = null;

            /**
             * Text of an HTML string, read through an inert DOMParser document
             * (no scripts run, no images load), never through a live element.
             *
             * @param {string} html The HTML
             * @returns {string} Its text, whitespace collapsed
             */
            function htmlToText(html) {
                var text = String(html || '');
                if (window.DOMParser) {
                    var doc = new window.DOMParser().parseFromString(text, 'text/html');
                    text = doc.body ? (doc.body.textContent || '') : '';
                }
                return text.replace(/\s+/g, ' ').trim();
            }

            /**
             * The description is untrusted API data: keep only its text and escape it.
             *
             * @param {string} description The topic description from the API
             * @returns {string} A safe paragraph, or '' when it has no text
             */
            function descriptionToIntroHtml(description) {
                var text = htmlToText(description);
                return text ? '<p>' + escapeHtml(text) + '</p>' : '';
            }

            /**
             * Find the TinyMCE instance of the intro editor, if TinyMCE has one.
             *
             * @returns {Object|null} The editor instance, or null
             */
            function getIntroTinyEditor() {
                var tiny = window.tinymce || window.tinyMCE;
                if (tiny && typeof tiny.get === 'function') {
                    return tiny.get('id_introeditor') || null;
                }
                return null;
            }

            /**
             * Whether intro HTML has neither text nor embedded media.
             *
             * @param {string} html The intro HTML
             * @returns {boolean} True when empty
             */
            function introIsEmpty(html) {
                return !htmlToText(html) && !/<(img|video|audio|iframe|object)\b/i.test(String(html || ''));
            }

            /**
             * Read the intro's current HTML from whichever editor holds it.
             *
             * @param {HTMLTextAreaElement} textarea The intro textarea
             * @param {Object|null} tinyEditor The TinyMCE instance, if any
             * @param {HTMLElement|null} attoNode Atto's contenteditable, if any
             * @returns {string} The intro HTML
             */
            function currentIntroHtml(textarea, tinyEditor, attoNode) {
                if (tinyEditor) {
                    return tinyEditor.getContent();
                }
                if (attoNode) {
                    return attoNode.innerHTML;
                }
                return textarea.value;
            }

            /**
             * Write HTML into the intro textarea and every editor showing it.
             *
             * @param {HTMLTextAreaElement} textarea The intro textarea
             * @param {string} html The HTML to write
             */
            function writeIntroHtml(textarea, html) {
                var tinyEditor = getIntroTinyEditor();
                if (tinyEditor) {
                    tinyEditor.setContent(html);
                    if (typeof tinyEditor.save === 'function') {
                        tinyEditor.save();
                    }
                }
                var attoNode = document.getElementById('id_introeditoreditable');
                if (attoNode) {
                    attoNode.innerHTML = html;
                }
                textarea.value = html;
                textarea.dispatchEvent(new Event('input', {bubbles: true}));
                textarea.dispatchEvent(new Event('change', {bubbles: true}));
                if (attoNode) {
                    // Atto copies its contenteditable into the textarea on input/change.
                    attoNode.dispatchEvent(new Event('input', {bubbles: true}));
                }
            }

            /**
             * Set the intro to the topic description, unless the teacher has edited the intro.
             *
             * @param {string} description The topic description from the API
             */
            function setIntroDescription(description) {
                var textarea = document.getElementById('id_introeditor');
                if (!textarea) {
                    return;
                }
                var html = descriptionToIntroHtml(description);
                var existing = currentIntroHtml(
                    textarea,
                    getIntroTinyEditor(),
                    document.getElementById('id_introeditoreditable')
                );
                // Editors normalise HTML (whitespace, entities), so compare the visible text.
                var untouched = introIsEmpty(existing) ||
                    (lastAutoIntroHtml !== null && htmlToText(existing) === htmlToText(lastAutoIntroHtml));
                if (!untouched) {
                    log('Skilland: intro edited by the teacher, not overwriting it');
                    return;
                }
                lastAutoIntroHtml = html;
                writeIntroHtml(textarea, html);

                // TinyMCE may still be initialising: set it again once Moodle's editor is ready.
                if (!getIntroTinyEditor() && typeof require === 'function') {
                    require(['editor_tiny/editor'], function(tinyModule) {
                        var instance = tinyModule && tinyModule.getInstanceForElementId ?
                            tinyModule.getInstanceForElementId('id_introeditor') : null;
                        if (instance && lastAutoIntroHtml === html) {
                            instance.setContent(html);
                            if (typeof instance.save === 'function') {
                                instance.save();
                            }
                        }
                    }, function() {
                        // Tiny is not the active editor.
                    });
                }
            }

            /**
             * Fetch a topic's lessons and render them, dropping a response a newer request superseded.
             *
             * @param {string} topicId The topic ID
             */
            function fetchLessons(topicId) {
                if (!lessonsContainer) {
                    return;
                }

                var seq = ++lessonsRequestSeq;
                lessonsContainer.innerHTML = '<em>' + escapeHtml(loadingText) + '</em>';
                setLessonsLoading(true);

                log('Skilland: Fetching lessons for topic', topicId);
                Ajax.call([{
                    methodname: 'mod_skilland_fetch_lessons_ajax',
                    args: {
                        topicid: topicId,
                        moodlecourseid: moodleCourseId
                    }
                }])[0].then(function(response) {
                    // A newer request or another topic owns the list now: drop this response.
                    if (seq !== lessonsRequestSeq || String(topicSelect.value) !== String(topicId)) {
                        return response;
                    }

                    if (response.error) {
                        selectedLessonsInput.value = '{}';
                        showLessonsError(lessonsContainer, response.error);
                        setLessonsLoading(false);
                        return response;
                    }

                    if (!response.lessons || response.lessons.length === 0) {
                        selectionsByTopic[topicId] = {};
                        selectedLessonsInput.value = '{}';
                        lessonsContainer.innerHTML = '<em>' + escapeHtml(noLessonsText) + '</em>';
                        setLessonsLoading(false);
                        return response;
                    }

                    log('Skilland: Lessons response received');
                    renderLessons(response.lessons, topicId);
                    setLessonsLoading(false);
                    return response;
                }).catch(function(error) {
                    if (seq !== lessonsRequestSeq || String(topicSelect.value) !== String(topicId)) {
                        return;
                    }
                    selectedLessonsInput.value = '{}';
                    showLessonsError(lessonsContainer, error.message);
                    setLessonsLoading(false);
                });
            }

            /**
             * Render a topic's lessons as checkboxes, plus any saved lessons Skilland no longer lists.
             *
             * @param {Object[]} lessons The lessons from the API
             * @param {string} topicId The topic ID
             */
            function renderLessons(lessons, topicId) {
                lessonsContainer.innerHTML = '';

                // Track if any lesson has new content available
                var hasAnyNewContent = false;

                // Get the current topic's order index
                var currentTopicOrderIndex = 1;
                if (topicId && topicsMap[topicId] && topicsMap[topicId].orderIndex) {
                    currentTopicOrderIndex = topicsMap[topicId].orderIndex;
                }

                // A topic seen before (or the saved one) is restored exactly, even when nothing was
                // ticked; a topic never shown gets every lesson ticked.
                var hasSavedSelection = Object.prototype.hasOwnProperty.call(selectionsByTopic, topicId);
                var savedSelection = hasSavedSelection ? selectionsByTopic[topicId] : {};

                // Create a list of checkboxes
                var list = document.createElement('div');
                list.className = 'skilland-lessons-list';

                lessons.forEach(function(lesson, lessonIndex) {
                    // The lesson's position in the topic in Skilland: the same code students see
                    // (skilland_lesson_label()), with a gap where a lesson is left out.
                    var lessonPosition = parseInt(lesson.position, 10) > 0 ? parseInt(lesson.position, 10) : lessonIndex + 1;

                    var card = document.createElement('label');
                    card.className = 'skilland-lesson-card';
                    card.setAttribute('for', 'lesson_' + lesson.id);

                    var checkbox = document.createElement('input');
                    checkbox.type = 'checkbox';
                    checkbox.id = 'lesson_' + lesson.id;
                    checkbox.value = lesson.id;
                    checkbox.dataset.updatedAt = lesson.updatedAt;
                    checkbox.dataset.name = lesson.name;
                    checkbox.dataset.position = String(lessonPosition);
                    checkbox.className = 'skilland-lesson-checkbox';

                    checkbox.checked = hasSavedSelection ? !!savedSelection[lesson.id] : true;

                    checkbox.addEventListener('change', function(event) {
                        event.stopPropagation();
                        updateSelectedState();
                    });

                    var content = document.createElement('div');
                    content.className = 'skilland-lesson-content';

                    var title = document.createElement('div');
                    title.className = 'skilland-lesson-title';
                    // Format: L{topicIndex}.{position} - {lessonName}
                    var lessonLabel = 'L' + currentTopicOrderIndex + '.' + lessonPosition;
                    title.textContent = lessonLabel + ' - ' + lesson.name;
                    content.appendChild(title);

                    var metaText = formatUpdatedAt(lesson.updatedAt);
                    if (metaText) {
                        var meta = document.createElement('div');
                        meta.className = 'skilland-lesson-meta';

                        var metaTextSpan = document.createElement('span');
                        metaTextSpan.textContent = metaText;
                        meta.appendChild(metaTextSpan);

                        // Check if there's newer content available from Skilland
                        var storedLesson = currentSelectedLessons[lesson.id];
                        if (storedLesson && storedLesson.updatedAt && hasNewerContent(lesson.updatedAt, storedLesson.updatedAt)) {
                            var pill = document.createElement('span');
                            pill.className = 'skilland-new-content-pill';
                            pill.textContent = newContentAvailableText;
                            meta.appendChild(pill);
                            hasAnyNewContent = true;
                        }

                        content.appendChild(meta);
                    }

                    card.appendChild(checkbox);
                    card.appendChild(content);
                    list.appendChild(card);
                });

                lessonsContainer.appendChild(list);

                // Any DB-saved lesson missing from this topic's own fresh API list is not
                // dropped silently (SKL-688): flag it in a warning block with an explicit
                // Remove-from-activity action, and keep it in updateSelectedState()'s
                // output until the teacher clicks Remove.
                missingLessonsByTopic[topicId] = {};
                if (String(topicId) === String(currentTopicId)) {
                    var apiLessonIds = {};
                    lessons.forEach(function(lesson) {
                        apiLessonIds[String(lesson.id)] = true;
                    });
                    var missingIds = Object.keys(currentSelectedLessons).filter(function(lessonId) {
                        return !apiLessonIds[String(lessonId)];
                    });
                    if (missingIds.length > 0) {
                        var missingBlock = document.createElement('div');
                        missingBlock.className = 'skilland-missing-lessons-warning alert alert-warning';

                        var missingTitle = document.createElement('div');
                        missingTitle.className = 'skilland-missing-lessons-title';
                        missingTitle.textContent = missingLessonsWarningText;
                        missingBlock.appendChild(missingTitle);

                        missingIds.forEach(function(lessonId) {
                            var storedLesson = currentSelectedLessons[lessonId] || {};
                            missingLessonsByTopic[topicId][lessonId] = {
                                updatedAt: storedLesson.updatedAt,
                                name: storedLesson.name || '',
                                position: storedLesson.position || 0
                            };

                            var row = document.createElement('div');
                            row.className = 'skilland-missing-lesson-row';

                            var label = document.createElement('span');
                            label.textContent = storedLesson.name || lessonId;
                            row.appendChild(label);

                            var removeBtn = document.createElement('button');
                            removeBtn.type = 'button';
                            removeBtn.className = 'btn btn-sm btn-outline-danger skilland-remove-missing-lesson';
                            removeBtn.textContent = removeMissingLessonText;
                            removeBtn.addEventListener('click', function(e) {
                                e.preventDefault();
                                removeMissingLesson(topicId, lessonId, row);
                            });
                            row.appendChild(removeBtn);

                            missingBlock.appendChild(row);
                        });

                        lessonsContainer.appendChild(missingBlock);
                    }
                }

                // Show/hide update button: a lesson with new content, or the snapshot check's offer.
                lessonsHaveNewContent = hasAnyNewContent;

                // Show Select All/Deselect All buttons and set up handlers
                var selectActions = document.getElementById('skilland-select-actions');
                if (selectActions && lessons.length > 0) {
                    selectActions.classList.remove('d-none');
                    setupSelectAllHandlers();
                }

                refreshUpdateContainer(topicId);
                renderedTopicId = topicId;
                updateSelectedState();
            }

            /**
             * Bind the Select all and Select none buttons, replacing any earlier listeners.
             */
            function setupSelectAllHandlers() {
                var selectAllBtn = document.getElementById('skilland-select-all');
                var selectNoneBtn = document.getElementById('skilland-select-none');

                if (selectAllBtn) {
                    // Remove old listeners by cloning
                    var newSelectAll = selectAllBtn.cloneNode(true);
                    selectAllBtn.parentNode.replaceChild(newSelectAll, selectAllBtn);
                    newSelectAll.addEventListener('click', function(e) {
                        e.preventDefault();
                        var checkboxes = document.querySelectorAll('#id_lessons_container .skilland-lesson-checkbox');
                        checkboxes.forEach(function(cb) {
                            cb.checked = true;
                        });
                        updateSelectedState();
                    });
                }

                if (selectNoneBtn) {
                    // Remove old listeners by cloning
                    var newSelectNone = selectNoneBtn.cloneNode(true);
                    selectNoneBtn.parentNode.replaceChild(newSelectNone, selectNoneBtn);
                    newSelectNone.addEventListener('click', function(e) {
                        e.preventDefault();
                        var checkboxes = document.querySelectorAll('#id_lessons_container .skilland-lesson-checkbox');
                        checkboxes.forEach(function(cb) {
                            cb.checked = false;
                        });
                        updateSelectedState();
                    });
                }
            }

            /**
             * Rebuild the selected_lessons hidden value from the rendered checkboxes.
             */
            function updateSelectedState() {
                // The hidden value is always the rendered topic's ticked checkboxes, rebuilt in DOM
                // order (insertion order becomes orderindex), plus any lessons missing from Skilland
                // that the teacher has not explicitly removed yet (SKL-688), which keep their stored
                // Skilland position. Nothing else reaches the hidden input.
                var state = {};
                if (renderedTopicId !== null) {
                    var checkboxes = document.querySelectorAll('#id_lessons_container .skilland-lesson-checkbox');
                    checkboxes.forEach(function(cb) {
                        if (cb.checked) {
                            // A lesson stored for this activity keeps its stored updatedAt (the version
                            // inside the installed SCORM); only a lesson not stored yet takes the API one.
                            var stored = currentSelectedLessons[cb.value];
                            state[cb.value] = {
                                updatedAt: stored ? stored.updatedAt : cb.dataset.updatedAt,
                                name: cb.dataset.name || '',
                                position: parseInt(cb.dataset.position, 10) || 0
                            };
                        }
                    });
                    var pendingMissing = missingLessonsByTopic[renderedTopicId] || {};
                    Object.keys(pendingMissing).forEach(function(lessonId) {
                        state[lessonId] = pendingMissing[lessonId];
                    });
                    selectionsByTopic[renderedTopicId] = state;
                }

                selectedLessonsInput.value = JSON.stringify(state);
            }

            /**
             * Explicitly forgets a DB-saved lesson the API no longer lists (SKL-688). This is
             * the only path that drops one: nothing removes it automatically on save.
             *
             * @param {string} topicId The topic ID
             * @param {string} lessonId The lesson ID
             * @param {HTMLElement} rowEl The lesson's warning row
             */
            function removeMissingLesson(topicId, lessonId, rowEl) {
                delete currentSelectedLessons[lessonId];
                if (missingLessonsByTopic[topicId]) {
                    delete missingLessonsByTopic[topicId][lessonId];
                }
                if (rowEl && rowEl.parentNode) {
                    rowEl.parentNode.removeChild(rowEl);
                }
                updateSelectedState();
            }

            /**
             * Show the "Edit in Skilland" button linked to the topic, or hide it when there is none.
             *
             * @param {Object|null} topic The topic
             */
            function updateEditButton(topic) {
                var editButtonContainer = document.getElementById('skilland-edit-button-container');
                var editLink = document.getElementById('skilland-edit-link');

                if (!editButtonContainer || !editLink) {
                    return;
                }

                if (topic && topic.id) {
                    // Show the button
                    editButtonContainer.classList.remove('d-none');

                    // Generate SSO URL
                    var ssoUrl = ssoRedirectUrl;
                    var params = {
                        'topicid': topic.id,
                        'sesskey': M.cfg.sesskey
                    };

                    // Pass Moodle course ID so sso_redirect.php can verify capability
                    // and look up the Skilland skill ID server-side.
                    if (moodleCourseId) {
                        params.courseid = moodleCourseId;
                    }

                    var urlParts = ssoUrl.split('?');
                    var baseUrl = urlParts[0];
                    var queryString = Object.keys(params).map(function(key) {
                        return encodeURIComponent(key) + '=' + encodeURIComponent(params[key]);
                    }).join('&');

                    editLink.href = baseUrl + '?' + queryString;

                    log('Skilland: Edit button updated for topic', topic.id);
                } else {
                    // Hide the button
                    editButtonContainer.classList.add('d-none');
                }
            }

            /**
             * Fetch topics via AJAX. Named so the Retry control (shown on failure) can
             * call it again without duplicating the request logic.
             */
            function fetchTopics() {
                hideTopicRetryControl();
                log('Skilland: Fetching topics for course', skillandCourseId);
                log('Skilland: About to call mod_skilland_fetch_topics_ajax');
                Ajax.call([{
                    methodname: 'mod_skilland_fetch_topics_ajax',
                    args: {
                        courseid: skillandCourseId,
                        moodlecourseid: moodleCourseId
                    }
                }])[0].then(function(response) {
                    log('Skilland: Topics response received');

                    if (response.error) {
                        showTopicFetchError();
                        Notification.addNotification({
                            message: escapeHtml(fillIn(strings.error_fetch_topics_detail, errorPlaceholder, response.error)),
                            type: 'error'
                        });
                        return response;
                    }

                    // Update Skilland Course ID display with actual course name if available.
                    if (response.course && response.course.name) {
                        var courseDisplayEl = document.querySelector(
                            '#fitem_id_skilland_course_id_display .felement, #fitem_id_skilland_course_id_display .fstatic');
                        if (courseDisplayEl) {
                            courseDisplayEl.innerHTML = '';
                            var nameSpan = document.createElement('span');
                            nameSpan.className = 'skilland-course-name';
                            nameSpan.textContent = response.course.name;
                            courseDisplayEl.appendChild(nameSpan);
                            // Only show code if it's different from the name and doesn't look like a long ID
                            if (response.course.code && response.course.code !== response.course.name &&
                                    response.course.code.length < 20) {
                                var codeSpan = document.createElement('span');
                                codeSpan.className = 'skilland-course-code';
                                codeSpan.textContent = ' (' + response.course.code + ')';
                                courseDisplayEl.appendChild(codeSpan);
                            }
                            // The editLinkHtml value is a trusted fragment built server-side by html_writer.
                            var editLinkSpan = document.createElement('span');
                            editLinkSpan.className = 'skilland-course-edit-link';
                            editLinkSpan.innerHTML = '(' + editLinkHtml + ')';
                            courseDisplayEl.appendChild(editLinkSpan);
                        }
                    }

                    // Clear and populate dropdown.
                    topicSelect.innerHTML = '<option value="">' + escapeHtml(selectTopicText) + '...</option>';
                    topicsMap = {};

                    if (response.topics && response.topics.length > 0) {
                        response.topics.forEach(function(topic, index) {
                            topic.orderIndex = topic.position || (index + 1); // Use API position, fallback to index
                            topicsMap[topic.id] = topic;
                            var optionText = 'T' + topic.orderIndex + ' - ' + topic.name;

                            var option = document.createElement('option');
                            option.textContent = optionText;
                            option.value = topic.id;
                            option.title = topic.id;
                            if (String(topic.id) === String(currentTopicId)) {
                                log('Skilland: Found matching topic option', topic.id);
                                option.selected = true;
                            }
                            topicSelect.appendChild(option);
                        });
                    } else {
                        var option = document.createElement('option');
                        option.textContent = noTopicsText;
                        topicSelect.appendChild(option);
                    }

                    topicSelect.disabled = false;

                    // If we have a current topic ID, fetch its lessons immediately - unless
                    // the saved topic is no longer in the fresh list (SKL-688): keep it as a
                    // disabled option and leave the saved topic id and lessons untouched,
                    // instead of silently falling back to the blank option and wiping both
                    // on the resulting change event.
                    if (currentTopicId) {
                        log('Skilland: Attempting to restore topic selection', currentTopicId);
                        if (topicsMap[currentTopicId]) {
                            topicSelect.value = String(currentTopicId);
                            if (savedTopicInput) {
                                savedTopicInput.value = currentTopicId;
                            }
                            selectTopic(String(currentTopicId), {userChange: false});
                        } else {
                            addStaleTopicOption(currentTopicId);
                            Notification.addNotification({
                                message: escapeHtml(topicNoLongerAvailableWarning),
                                type: 'warning'
                            });
                            renderStaleTopicLessons();
                        }
                    }
                    return response;
                }).catch(function(error) {
                    log('Skilland: AJAX error', error && error.message);
                    showTopicFetchError();
                    Notification.addNotification({
                        message: escapeHtml(fillIn(strings.error_fetch_topics_detail, errorPlaceholder,
                            error.message || JSON.stringify(error))),
                        type: 'error'
                    });
                });
            }

            /**
             * Re-adds the saved topic id as a disabled, selected option so it stays visible
             * and the select keeps its value, without letting the teacher pick it again.
             *
             * @param {string} topicId The saved topic ID
             */
            function addStaleTopicOption(topicId) {
                var option = document.createElement('option');
                option.value = String(topicId);
                option.textContent = topicNoLongerAvailableText;
                option.disabled = true;
                option.selected = true;
                topicSelect.appendChild(option);
                topicSelect.value = String(topicId);
            }

            /**
             * Shows the DB-saved lesson selection read-only, without calling the lessons API
             * for a topic that no longer exists there. Nothing here touches the hidden input
             * or the per-topic map, so the value already rendered server-side is what gets saved.
             */
            function renderStaleTopicLessons() {
                lessonsContainer.innerHTML = '';
                var ids = Object.keys(currentSelectedLessons);
                if (ids.length === 0) {
                    lessonsContainer.innerHTML = '<em>' + escapeHtml(noLessonsText) + '</em>';
                    return;
                }
                var list = document.createElement('div');
                list.className = 'skilland-lessons-list';
                ids.forEach(function(lessonId) {
                    var card = document.createElement('div');
                    card.className = 'skilland-lesson-card';
                    var content = document.createElement('div');
                    content.className = 'skilland-lesson-content';
                    var title = document.createElement('div');
                    title.className = 'skilland-lesson-title';
                    title.textContent = currentSelectedLessons[lessonId].name || lessonId;
                    content.appendChild(title);
                    card.appendChild(content);
                    list.appendChild(card);
                });
                lessonsContainer.appendChild(list);
            }

            /**
             * Keeps the topic select usable on a fetch failure: the saved topic (if any)
             * stays selectable so unrelated settings can still be saved, and a Retry control
             * lets the teacher try the same request again without reloading the page.
             */
            function showTopicFetchError() {
                topicSelect.innerHTML = '';
                if (currentTopicId) {
                    var keepOption = document.createElement('option');
                    keepOption.value = String(currentTopicId);
                    keepOption.textContent = currentTopicUnavailableText;
                    keepOption.selected = true;
                    topicSelect.appendChild(keepOption);
                    topicSelect.disabled = false;
                } else {
                    var errorOption = document.createElement('option');
                    errorOption.value = '';
                    errorOption.textContent = errorText;
                    topicSelect.appendChild(errorOption);
                    topicSelect.disabled = true;
                }
                showTopicRetryControl();
            }

            /**
             * Show the Retry button next to the topic select, creating it the first time.
             */
            function showTopicRetryControl() {
                var retryBtn = document.getElementById('skilland-topic-retry');
                if (retryBtn) {
                    retryBtn.style.display = '';
                    return;
                }
                retryBtn = document.createElement('button');
                retryBtn.type = 'button';
                retryBtn.id = 'skilland-topic-retry';
                retryBtn.className = 'btn btn-sm btn-outline-secondary ml-2';
                retryBtn.textContent = retryText;
                retryBtn.addEventListener('click', function(e) {
                    e.preventDefault();
                    fetchTopics();
                });
                topicSelect.parentNode.insertBefore(retryBtn, topicSelect.nextSibling);
            }

            /**
             * Hide the topic Retry button, if it exists.
             */
            function hideTopicRetryControl() {
                var retryBtn = document.getElementById('skilland-topic-retry');
                if (retryBtn) {
                    retryBtn.style.display = 'none';
                }
            }

            fetchTopics();
        }
    }

    /**
     * Initialise the activity settings form.
     *
     * @param {Object} config Configuration object
     * @param {boolean} [config.missingcourseid] The course has no Skilland Course ID: only hide the form
     * @param {boolean} [config.debug] Whether to enable debug logging (devmode)
     * @param {string} config.skillandcourseid The Skilland course (skill) ID mapped to this course
     * @param {number} config.moodlecourseid The Moodle course ID
     * @param {string} config.currenttopicid The saved topic ID ('' for a new activity)
     * @param {string} config.currentlessonsid Id of the element whose data-lessons holds the saved lessons JSON
     * @param {boolean} config.hasscorm The activity has a provisioned SCORM (SKL-655)
     * @param {number} config.studentattemptcount Students with progress on the saved topic (SKL-697)
     * @param {number} config.skillandinstanceid The skilland record ID (0 for a new activity)
     * @param {number} config.cmid The course module ID (0 for a new activity)
     * @param {string} config.ssourl The sso_redirect.php URL
     * @param {string} config.editlinkhtml Trusted "Edit course settings" link built by html_writer
     */
    var init = function(config) {
        config = config || {};
        debug = !!config.debug;

        if (config.missingcourseid) {
            whenReady(hideUnmappedFormFields);
            return;
        }

        // Nothing is interactive until the strings the handlers show have resolved: the topic
        // select and the Update button stay disabled meanwhile, so a fast click can never
        // reach a handler that has no text to show.
        var topicSelect = document.getElementById('id_skilland_topicid');
        if (topicSelect) {
            topicSelect.disabled = true;
        }
        var updateBtn = document.getElementById('skilland-update-btn');
        if (updateBtn) {
            updateBtn.disabled = true;
        }

        var requests = stringRequests(parseInt(config.studentattemptcount, 10) || 0);
        var started = false;
        var start = function(values) {
            if (started) {
                return;
            }
            started = true;
            var strings = {};
            requests.forEach(function(request, index) {
                strings[request.key] = values && typeof values[index] === 'string' ? values[index] : request.key;
            });
            whenReady(function() {
                initActivityForm(config, strings);
            });
        };

        Str.get_strings(requests).done(start).fail(function(error) {
            // A string failure must not leave the form unusable: report it and carry on with the keys.
            Notification.exception(error);
            start(null);
        });
    };

    return {
        init: init
    };
});
