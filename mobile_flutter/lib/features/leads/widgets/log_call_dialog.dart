import 'dart:async';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:intl/intl.dart' show DateFormat;
import 'package:lucide_icons_flutter/lucide_icons.dart';
import 'package:provider/provider.dart';
import 'package:url_launcher/url_launcher.dart';
import '../../../core/theme/app_colors.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/app_text_styles.dart';
import '../../../core/theme/app_theme.dart';
import '../../../core/utils/currency_formatter.dart';
import '../../../core/utils/stage_note_guard.dart';
import '../../../core/utils/tr.dart';
import '../../../data/models/call_log_model.dart';
import '../../../data/models/lead_model.dart';
import '../../../data/services/call_logs_service.dart';
import '../../../data/services/pending_call_saves.dart';
import '../../../state/leads_provider.dart';

/// Lifecycle observer that detects when the user returns from the native phone
/// dialer after tapping "Call Now", captures the device call log metadata
/// (duration, timestamp, call status), attaches it to the lead's history,
/// and automatically triggers the Post-Call Modal.
class _PostCallLifecycleWaiter with WidgetsBindingObserver {
  final BuildContext context;
  final LeadModel lead;
  final DateTime callStartedAt;
  final VoidCallback? onCompleted;

  bool _wentBackground = false;
  bool _modalShown = false;
  Timer? _webFallbackTimer;

  _PostCallLifecycleWaiter({
    required this.context,
    required this.lead,
    required this.callStartedAt,
    this.onCompleted,
  });

  void start() {
    WidgetsBinding.instance.addObserver(this);
    // On Web (Chrome) or desktop environments where launching tel: might not
    // pause the Flutter lifecycle, trigger the post-call modal after a brief delay
    // if the app hasn't paused.
    _webFallbackTimer = Timer(
      const Duration(milliseconds: kIsWeb ? 900 : 2200),
      () {
        if (!_wentBackground && !_modalShown) {
          _triggerModal(initialDuration: 60);
        }
      },
    );
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.inactive ||
        state == AppLifecycleState.paused ||
        state == AppLifecycleState.hidden) {
      _wentBackground = true;
      _webFallbackTimer?.cancel();
    } else if (state == AppLifecycleState.resumed && _wentBackground && !_modalShown) {
      final elapsed = DateTime.now().difference(callStartedAt).inSeconds;
      _triggerModal(initialDuration: elapsed > 0 ? elapsed.clamp(5, 3600) : 60);
    }
  }

  void _triggerModal({required int initialDuration}) {
    if (_modalShown) return;
    _modalShown = true;
    _webFallbackTimer?.cancel();
    WidgetsBinding.instance.removeObserver(this);

    if (!context.mounted) return;

    // The popup opens right away. Reading the phone's call log and saving the call to the server used to run
    // BEFORE it appeared (a 0.5 s pause + the whole device call log + two network calls), which is what made it
    // slow. Now that work runs in the background and fills in the duration when it is ready.
    final Future<DeviceCallMetadata?> metadataFuture = kIsWeb ? Future.value(null) : _captureInBackground();

    unawaited(() async {
      await LogCallDialog.show(
        context,
        lead: lead,
        initialChannel: 'Call',
        initialDurationSeconds: initialDuration,
        isPostCallPopup: true,
        metadataFuture: metadataFuture,
      );
      onCompleted?.call();
    }());
  }

  /// The phone writes the finished call to its call log a moment after the call ends: try now, then once more.
  Future<DeviceCallMetadata?> _captureInBackground() async {
    for (final wait in const [Duration(milliseconds: 300), Duration(milliseconds: 1400)]) {
      await Future.delayed(wait);
      try {
        final m = await CallLogsService().captureAndSyncCallForLead(
          leadId: lead.id,
          leadName: lead.name,
          leadPhone: lead.phone,
          callStartedAt: callStartedAt,
          projectName: lead.project,
        );
        if (m != null) return m;
      } catch (_) {}
    }
    return null;
  }
}

class _CallOutcomeOption {
  final String key;
  final String label;
  final String labelAr;
  final String nextStage;
  final IconData icon;
  final Color color;
  final bool suggestsSchedule;

  const _CallOutcomeOption({
    required this.key,
    required this.label,
    required this.labelAr,
    required this.nextStage,
    required this.icon,
    required this.color,
    this.suggestsSchedule = false,
  });
}

class LogCallDialog extends StatefulWidget {
  final LeadModel lead;
  final String initialChannel;
  final int initialDurationSeconds;
  final bool isPostCallPopup;
  final DeviceCallMetadata? capturedMetadata;
  /// Filled in later by the post-call flow (the dialog opens first, the device call log is read in the background).
  final Future<DeviceCallMetadata?>? metadataFuture;

  const LogCallDialog({
    super.key,
    required this.lead,
    this.initialChannel = 'Call',
    this.initialDurationSeconds = 60,
    this.isPostCallPopup = false,
    this.capturedMetadata,
    this.metadataFuture,
  });

  /// Dial the lead's phone number via native dialer and automatically pop up
  /// the Post-Call Outcome Modal when the user returns to the app.
  static Future<void> dialAndTrack(
    BuildContext context, {
    required LeadModel lead,
    VoidCallback? onCompleted,
  }) async {
    final cleanPhone = lead.phone.replaceAll(RegExp(r'\s+'), '');
    if (cleanPhone.isEmpty) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('No phone number available for this lead')),
        );
      }
      return;
    }

    final waiter = _PostCallLifecycleWaiter(
      context: context,
      lead: lead,
      callStartedAt: DateTime.now(),
      onCompleted: onCompleted,
    );
    waiter.start();

    final uri = Uri.parse('tel:$cleanPhone');
    try {
      await launchUrl(uri);
    } catch (_) {
      // Even if native dialer cannot be launched on a simulator/browser,
      // the waiter's fallback will still open the Post-Call Outcome Modal.
    }
  }

  static Future<void> show(
    BuildContext context, {
    required LeadModel lead,
    String initialChannel = 'Call',
    int initialDurationSeconds = 60,
    bool isPostCallPopup = false,
    DeviceCallMetadata? capturedMetadata,
    Future<DeviceCallMetadata?>? metadataFuture,
  }) {
    return showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      isDismissible: false,
      // A swipe-down would silently throw away the call outcome that was just entered.
      enableDrag: false,
      backgroundColor: Colors.transparent,
      elevation: 0,
      builder: (_) => LogCallDialog(
        lead: lead,
        initialChannel: initialChannel,
        initialDurationSeconds: initialDurationSeconds,
        isPostCallPopup: isPostCallPopup,
        capturedMetadata: capturedMetadata,
        metadataFuture: metadataFuture,
      ),
    );
  }

  @override
  State<LogCallDialog> createState() => _LogCallDialogState();
}

class _LogCallDialogState extends State<LogCallDialog> {
  late String _channel;
  String _outcome = 'Answered';
  // Notifiers, so dragging the slider or typing repaints only the part that shows the value.
  late final ValueNotifier<int> _duration;
  DeviceCallMetadata? _meta; // the device call, once read (maybe after the popup is already open)
  bool _outcomeTouched = false;
  bool _durationTouched = false;
  final _notesController = TextEditingController();
  // Keeps the text field (and its focus) alive when the sheet switches to the short-screen layout.
  final _composerKey = GlobalKey();
  bool _isSubmitting = false;
  // Sales users cannot change the stage without a written note (owners and admins can). Strict until the role is known.
  bool _noteRequired = true;

  // Follow-up / Meeting scheduling state
  DateTime? _scheduledDate;
  TimeOfDay _scheduledTime = const TimeOfDay(hour: 11, minute: 0);

  // Quick Payment Calculator toggle inside Post-Call modal
  bool _showQuickCalc = false;
  late final TextEditingController _calcPriceCtrl;
  final TextEditingController _calcDownPctCtrl = TextEditingController(text: '10');
  final TextEditingController _calcYearsCtrl = TextEditingController(text: '8');

  static const List<String> _channels = ['Call', 'WhatsApp', 'Meeting', 'Site Visit'];

  static const List<_CallOutcomeOption> _outcomeOptions = [
    _CallOutcomeOption(
      key: 'Answered',
      label: 'Answered',
      labelAr: 'تم الرد',
      nextStage: 'Following Up',
      icon: LucideIcons.phoneCall,
      color: Color(0xFF10B981),
      suggestsSchedule: true,
    ),
    _CallOutcomeOption(
      key: 'No Answer',
      label: 'No Answer',
      labelAr: 'لم يتم الرد',
      nextStage: 'No Answer',
      icon: LucideIcons.phoneMissed,
      color: Color(0xFFF59E0B),
      suggestsSchedule: true,
    ),
    _CallOutcomeOption(
      key: 'No Answer At All',
      label: 'No Answer At All',
      labelAr: 'لا يوجد رد نهائياً',
      nextStage: 'No Answer At All',
      icon: LucideIcons.phoneOff,
      color: Color(0xFFF59E0B),
      suggestsSchedule: true,
    ),
    _CallOutcomeOption(
      key: 'Interested',
      label: 'Interested',
      labelAr: 'مهتم',
      nextStage: 'Interested',
      icon: LucideIcons.sparkles,
      color: Color(0xFF10B981),
      suggestsSchedule: true,
    ),
    _CallOutcomeOption(
      key: 'Follow-up',
      label: 'Follow-up',
      labelAr: 'متابعة',
      nextStage: 'Following Up',
      icon: LucideIcons.calendarClock,
      color: Color(0xFF3B82F6),
      suggestsSchedule: true,
    ),
    _CallOutcomeOption(
      key: 'Meeting',
      label: 'Meeting',
      labelAr: 'اجتماع',
      nextStage: 'Meeting',
      icon: LucideIcons.calendarCheck,
      color: Color(0xFF8B5CF6),
      suggestsSchedule: true,
    ),
    _CallOutcomeOption(
      key: 'Follow Up After Meeting',
      label: 'Follow Up After Meeting',
      labelAr: 'متابعة بعد الاجتماع',
      nextStage: 'Follow Up After Meeting',
      icon: LucideIcons.calendarClock,
      color: Color(0xFF06B6D4),
      suggestsSchedule: true,
    ),
    _CallOutcomeOption(
      key: 'Schedule Meeting',
      label: 'Schedule Meeting',
      labelAr: 'تحديد موعد',
      nextStage: 'Meeting',
      icon: LucideIcons.calendarCheck,
      color: Color(0xFF8B5CF6),
      suggestsSchedule: true,
    ),
    _CallOutcomeOption(
      key: 'Site Visit',
      label: 'Site Visit',
      labelAr: 'معاينة موقع',
      nextStage: 'Meeting',
      icon: LucideIcons.mapPin,
      color: Color(0xFF6366F1),
      suggestsSchedule: true,
    ),
    _CallOutcomeOption(
      key: 'Not Interested',
      label: 'Not Interested',
      labelAr: 'غير مهتم',
      nextStage: 'Not Interested',
      icon: LucideIcons.thumbsDown,
      color: Color(0xFFEF4444),
    ),
    _CallOutcomeOption(
      key: 'Wrong Phone',
      label: 'Wrong Phone',
      labelAr: 'رقم خاطئ',
      nextStage: 'Wrong Number',
      icon: LucideIcons.phoneOff,
      color: Color(0xFF64748B),
    ),
    _CallOutcomeOption(
      key: 'Closed Number',
      label: 'Closed Number',
      labelAr: 'رقم مغلق',
      nextStage: 'Closed Number',
      icon: LucideIcons.ban,
      color: Color(0xFF64748B),
    ),
    _CallOutcomeOption(
      key: 'Won Deal',
      label: 'Won Deal',
      labelAr: 'صفقة ناجحة',
      nextStage: 'Done Deal',
      icon: LucideIcons.trophy,
      color: Color(0xFF059669),
    ),
  ];

  /// Tile order on screen: the everyday results first, related ones side by side. One key = a full-width tile.
  static const List<List<String>> _outcomeRows = [
    ['Answered', 'No Answer'],
    ['Interested', 'Not Interested'],
    ['Follow-up', 'No Answer At All'],
    ['Meeting', 'Schedule Meeting'],
    ['Follow Up After Meeting'],
    ['Site Visit', 'Won Deal'],
    ['Wrong Phone', 'Closed Number'],
  ];

  static const List<String> _quickNoteTemplates = [
    'Sent Brochure via WhatsApp',
    'Requested callback tomorrow',
    'Interested in payment plan',
    'Discussed residential units',
    'Busy — call back later',
  ];

  @override
  void initState() {
    super.initState();
    _channel = widget.initialChannel;
    _meta = widget.capturedMetadata;
    _duration = ValueNotifier(_meta?.durationSeconds ?? widget.initialDurationSeconds);
    if (_meta != null) {
      _outcome = _meta!.detectedOutcome;
    }
    widget.metadataFuture?.then((m) {
      if (!mounted || m == null) return;
      setState(() {
        _meta = m;
        if (!_durationTouched) _duration.value = m.durationSeconds;
        if (!_outcomeTouched) _outcome = m.detectedOutcome;
      });
    }).catchError((_) {});
    final defaultPrice = (widget.lead.budgetMax ?? widget.lead.budgetMin ?? 3500000).toInt();
    _calcPriceCtrl = TextEditingController(text: defaultPrice.toString());

    // Default follow-up date to tomorrow for follow-up/meeting outcomes
    _scheduledDate = DateTime.now().add(const Duration(days: 1));
    StageNoteGuard.isAdmin().then((admin) {
      if (mounted) setState(() => _noteRequired = !admin);
    });
  }

  @override
  void dispose() {
    _duration.dispose();
    _notesController.dispose();
    _calcPriceCtrl.dispose();
    _calcDownPctCtrl.dispose();
    _calcYearsCtrl.dispose();
    super.dispose();
  }

  _CallOutcomeOption get _selectedOption =>
      _outcomeOptions.firstWhere((o) => o.key == _outcome, orElse: () => _outcomeOptions.first);

  bool get _needsSchedule =>
      _outcome == 'Follow-up' ||
      _outcome == 'Follow Up After Meeting' ||
      _outcome == 'Meeting' ||
      _outcome == 'Schedule Meeting' ||
      _outcome == 'Site Visit' ||
      _outcome == 'Interested' ||
      _outcome == 'No Answer'; // "No Answer At All" never gets a follow-up

  Future<void> _pickScheduleDate() async {
    final now = DateTime.now();
    final picked = await showDatePicker(
      context: context,
      initialDate: _scheduledDate ?? now.add(const Duration(days: 1)),
      firstDate: now,
      lastDate: now.add(const Duration(days: 365)),
    );
    if (picked != null) {
      setState(() => _scheduledDate = picked);
    }
  }

  Future<void> _pickScheduleTime() async {
    final picked = await showTimePicker(
      context: context,
      initialTime: _scheduledTime,
    );
    if (picked != null) {
      setState(() => _scheduledTime = picked);
    }
  }

  void _appendQuickNote(String text) {
    final cur = _notesController.text.trim();
    _notesController.text = cur.isEmpty ? text : '$cur • $text';
    _notesController.selection = TextSelection.fromPosition(
      TextPosition(offset: _notesController.text.length),
    );
  }

  Future<void> _submit() async {
    if (_isSubmitting) return;
    setState(() => _isSubmitting = true);

    // Still reading the phone's call log? Wait a moment for it, so the same call is not saved twice.
    if (_meta == null && widget.metadataFuture != null) {
      try {
        _meta = await widget.metadataFuture!.timeout(const Duration(seconds: 3));
      } catch (_) {}
    }
    if (!mounted) return;

    String? followUpDateStr;
    String? followUpTimeStr;

    if (_needsSchedule && _scheduledDate != null) {
      followUpDateStr = DateFormat('yyyy-MM-dd').format(_scheduledDate!);
      followUpTimeStr =
          '${_scheduledTime.hour.toString().padLeft(2, '0')}:${_scheduledTime.minute.toString().padLeft(2, '0')}';
    }

    final selectedOpt = _selectedOption;
    final callLog = CallLogModel(
      id: _meta?.syncedCallLogId ?? '',
      entityType: 'lead',
      entityId: widget.lead.id,
      contactName: widget.lead.name,
      contactPhone: widget.lead.phone,
      channel: _channel,
      direction: _meta?.direction ?? 'outgoing',
      durationSeconds: _channel == 'Call' ? _duration.value : 0,
      outcome: _outcome,
      notes: _notesController.text.trim(),
      // Always carry a client_ref: it makes a retry update the same call-log row instead of adding a duplicate.
      clientRef: _meta?.clientRef ??
          'manual-${widget.lead.id}-${DateTime.now().millisecondsSinceEpoch}',
      projectName: widget.lead.project,
    );

    final leadsProvider = context.read<LeadsProvider>();
    final messenger = ScaffoldMessenger.of(context);
    final leadId = widget.lead.id;
    final stage = selectedOpt.nextStage;
    final summary = '$_outcome (${selectedOpt.labelAr}) → $stage';

    // The agent sees the new stage immediately; the server write is made durable below.
    leadsProvider.applyLocalStatus(leadId, stage, followUpDue: followUpDateStr);

    if (mounted) {
      Navigator.pop(context);
      messenger.hideCurrentSnackBar();
      messenger.showSnackBar(
        SnackBar(
          content: Text('Saving: $summary'),
          backgroundColor: AppColors.primary,
          behavior: SnackBarBehavior.floating,
          duration: const Duration(seconds: 2),
        ),
      );
    }

    // Written to the phone first, then sent. If the connection is down or the app is killed, it is kept and
    // retried automatically, so a finished call is never lost.
    unawaited(() async {
      final savedNow = await PendingCallSaves.instance.enqueue(
        call: callLog,
        leadId: leadId,
        stage: stage,
        followUpDate: followUpDateStr,
        followUpTime: followUpTimeStr,
      );
      messenger.hideCurrentSnackBar();
      messenger.showSnackBar(
        SnackBar(
          content: Text(
            savedNow
                ? 'Saved: $summary'
                : 'No connection — kept on this phone, it will sync automatically',
          ),
          backgroundColor: savedNow ? AppColors.primary : const Color(0xFFF59E0B),
          behavior: SnackBarBehavior.floating,
        ),
      );
    }());
  }

  void _selectOutcome(String key) {
    HapticFeedback.selectionClick();
    setState(() {
      _outcomeTouched = true;
      _outcome = key;
    });
  }

  @override
  Widget build(BuildContext context) {
    final p = context.palette;
    final header = _buildHeader(p);
    final body = _buildBody(p);
    final composer = KeyedSubtree(key: _composerKey, child: _buildComposer(p));

    // While a save is being prepared (at most 3 s) the sheet stays open: closing it then would drop the entry.
    return PopScope(
      canPop: !_isSubmitting,
      child: ConstrainedBox(
        constraints: BoxConstraints(maxHeight: MediaQuery.sizeOf(context).height * 0.92),
        child: Material(
          color: p.card,
          shape: RoundedRectangleBorder(
            borderRadius: AppRadius.sheet,
            side: BorderSide(color: p.border),
          ),
          clipBehavior: Clip.antiAlias,
          child: _KeyboardPadding(
            child: LayoutBuilder(
              builder: (context, box) {
                // Short of height (small phone with the keyboard open): the header scrolls away first, the note and
                // Save stay pinned. Only when even those do not fit (landscape + keyboard) does everything scroll.
                final scaler = MediaQuery.textScalerOf(context);
                final pinHeader = box.maxHeight >= scaler.scale(340);
                final pinComposer = box.maxHeight >= scaler.scale(250);
                return Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    if (pinHeader) header,
                    Flexible(
                      child: SingleChildScrollView(
                        reverse: !pinComposer, // keeps the note, at the end, in view
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [if (!pinHeader) header, body, if (!pinComposer) composer],
                        ),
                      ),
                    ),
                    if (pinComposer) composer,
                  ],
                );
              },
            ),
          ),
        ),
      ),
    );
  }

  // ── Header: who was called, and the stage the lead will move to ─────────────

  Widget _buildHeader(AppPalette p) {
    final text = context.text;
    final lead = widget.lead;
    final hasProject = lead.project != null && lead.project!.isNotEmpty;

    return Padding(
      padding: const EdgeInsetsDirectional.fromSTEB(AppSpacing.lg, AppSpacing.sm, AppSpacing.xs, AppSpacing.sm),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: 36,
            height: 4,
            margin: const EdgeInsetsDirectional.only(end: AppSpacing.md, bottom: AppSpacing.sm),
            decoration: BoxDecoration(color: p.border, borderRadius: BorderRadius.circular(AppRadius.pill)),
          ),
          Row(
            children: [
              Container(
                width: 44,
                height: 44,
                decoration: BoxDecoration(color: p.accentSoft, borderRadius: BorderRadius.circular(AppRadius.sm)),
                child: Icon(LucideIcons.phoneCall, size: 20, color: p.accent),
              ),
              const SizedBox(width: AppSpacing.md),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Flexible(
                          child: Text(
                            widget.isPostCallPopup ? 'Post-Call Summary' : 'Log Touchpoint',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: text.labelSmall?.copyWith(letterSpacing: 0),
                          ),
                        ),
                        const SizedBox(width: AppSpacing.sm),
                        Flexible(child: _StageBadge(stage: _selectedOption.nextStage)),
                      ],
                    ),
                    Text(
                      lead.name.isNotEmpty ? lead.name : 'Lead',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: text.titleLarge,
                    ),
                    Text.rich(
                      TextSpan(
                        children: [
                          TextSpan(text: '\u2066${lead.phone}\u2069'), // isolated, so "+20…" reads correctly in RTL
                          if (hasProject)
                            TextSpan(
                              text: '  •  Project: ${lead.project}',
                              style: TextStyle(color: p.accent, fontWeight: FontWeight.w600),
                            ),
                        ],
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: text.bodySmall,
                    ),
                  ],
                ),
              ),
              IconButton(
                tooltip: MaterialLocalizations.of(context).closeButtonTooltip,
                constraints: const BoxConstraints(minWidth: AppSpacing.tap, minHeight: AppSpacing.tap),
                icon: Icon(LucideIcons.x, size: 20, color: p.subtext),
                onPressed: _isSubmitting ? null : () => Navigator.pop(context),
              ),
            ],
          ),
        ],
      ),
    );
  }

  // ── Scrolling part: outcome, schedule, call details ─────────────────────────

  Widget _buildBody(AppPalette p) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(AppSpacing.lg, AppSpacing.xs, AppSpacing.lg, AppSpacing.lg),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const _SectionTitle('Select Call Outcome / نتيجة المكالمة'),
          const SizedBox(height: AppSpacing.sm),
          for (final (i, row) in _outcomeRows.indexed) ...[
            if (i > 0) const SizedBox(height: 6),
            Row(
              children: [
                for (final (j, key) in row.indexed) ...[
                  if (j > 0) const SizedBox(width: 6),
                  Expanded(
                    child: _OutcomeTile(
                      option: _outcomeOptions.firstWhere((o) => o.key == key),
                      selected: key == _outcome,
                      onTap: () => _selectOutcome(key),
                    ),
                  ),
                ],
              ],
            ),
          ],
          if (_needsSchedule) ...[
            const SizedBox(height: AppSpacing.lg),
            _buildSchedule(p),
          ],
          const SizedBox(height: AppSpacing.lg),
          _buildChannels(p),
          // Below the outcomes on purpose: it arrives a moment after the sheet opens and must not move the tiles
          // while the agent is about to tap one.
          if (_meta != null) ...[
            const SizedBox(height: AppSpacing.md),
            _buildSyncedCall(p),
          ],
          if (_channel == 'Call') ...[
            const SizedBox(height: AppSpacing.md),
            _buildDuration(p),
          ],
          const SizedBox(height: AppSpacing.xs),
          Align(
            alignment: AlignmentDirectional.centerStart,
            child: TextButton.icon(
              onPressed: () => setState(() => _showQuickCalc = !_showQuickCalc),
              style: TextButton.styleFrom(
                foregroundColor: p.info,
                minimumSize: const Size(64, AppSpacing.tap),
                padding: const EdgeInsets.symmetric(horizontal: AppSpacing.xs),
              ),
              icon: const Icon(LucideIcons.calculator, size: 18),
              label: Text(
                _showQuickCalc ? 'Hide Calc' : 'Payment Calc',
                style: context.text.labelMedium?.copyWith(color: p.info),
              ),
            ),
          ),
          if (_showQuickCalc) _buildInlinePaymentCalculator(p),
        ],
      ),
    );
  }

  Widget _buildSchedule(AppPalette p) {
    final text = context.text;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: _SectionTitle(
                _outcome == 'Schedule Meeting' || _outcome == 'Site Visit'
                    ? 'Schedule Meeting / Site Visit'
                    : 'Schedule Next Follow-up',
                icon: LucideIcons.calendarClock,
              ),
            ),
            // Keeps its place when there is nothing to skip, so the rows below do not jump.
            Visibility.maintain(
              visible: _scheduledDate != null,
              child: TextButton(
                onPressed: () => setState(() => _scheduledDate = null),
                style: TextButton.styleFrom(minimumSize: const Size(AppSpacing.tap, AppSpacing.tap)),
                child: Text('Skip', style: text.labelMedium?.copyWith(color: p.subtext)),
              ),
            ),
          ],
        ),
        Row(
          children: [
            for (final (i, preset) in const [('Today', 0), ('Tomorrow', 1), ('In 2 Days', 2), ('Next Week', 7)].indexed) ...[
              if (i > 0) const SizedBox(width: 6),
              Expanded(child: _buildDatePreset(preset.$1, preset.$2)),
            ],
          ],
        ),
        const SizedBox(height: 6),
        Row(
          children: [
            Expanded(
              flex: 3,
              child: _PickerButton(
                icon: LucideIcons.calendar,
                label: _scheduledDate != null ? DateFormat('EEE, dd MMM yyyy').format(_scheduledDate!) : 'Select Date',
                onTap: _pickScheduleDate,
              ),
            ),
            const SizedBox(width: 6),
            Expanded(
              flex: 2,
              child: _PickerButton(
                icon: LucideIcons.clock,
                label: _scheduledTime.format(context),
                onTap: _pickScheduleTime,
              ),
            ),
          ],
        ),
      ],
    );
  }

  Widget _buildDatePreset(String label, int daysOffset) {
    final target = DateTime.now().add(Duration(days: daysOffset));
    return _Segment(
      label: label,
      selected: DateUtils.isSameDay(_scheduledDate, target),
      onTap: () => setState(() => _scheduledDate = target),
    );
  }

  Widget _buildChannels(AppPalette p) {
    return Row(
      children: [
        for (final (i, ch) in _channels.indexed) ...[
          if (i > 0) const SizedBox(width: 6),
          Expanded(
            child: _Segment(label: ch, selected: ch == _channel, onTap: () => setState(() => _channel = ch)),
          ),
        ],
      ],
    );
  }

  Widget _buildSyncedCall(AppPalette p) {
    final m = _meta!;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Icon(LucideIcons.checkCircle2, size: 16, color: p.success),
        const SizedBox(width: AppSpacing.sm),
        Expanded(
          child: Text(
            'Device Call Synced: ${m.callTypeLabel} (${m.detectedOutcome}) • ${m.durationSeconds}s • ${DateFormat('HH:mm:ss').format(m.timestamp.toLocal())}',
            style: context.text.bodySmall?.copyWith(color: p.success, fontWeight: FontWeight.w600),
          ),
        ),
      ],
    );
  }

  Widget _buildDuration(AppPalette p) {
    final text = context.text;
    return ValueListenableBuilder<int>(
      valueListenable: _duration,
      builder: (context, seconds, _) => Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              const Expanded(child: _SectionTitle('Call Duration')),
              Text('${seconds ~/ 60}m ${seconds % 60}s', style: text.titleSmall?.copyWith(color: p.accent)),
            ],
          ),
          Slider(
            value: seconds.clamp(0, 600).toDouble(),
            min: 0,
            max: 600,
            divisions: 60,
            activeColor: p.accent,
            inactiveColor: p.border,
            onChanged: (val) {
              _durationTouched = true;
              _duration.value = val.toInt();
            },
          ),
        ],
      ),
    );
  }

  // ── Pinned part: quick notes, the note itself and Save, always within thumb reach ──

  Widget _buildComposer(AppPalette p) {
    final text = context.text;
    return DecoratedBox(
      decoration: BoxDecoration(
        color: p.card,
        border: Border(top: BorderSide(color: p.border)),
      ),
      child: Padding(
        padding: const EdgeInsets.only(top: AppSpacing.md, bottom: AppSpacing.md),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const Padding(
              padding: EdgeInsets.symmetric(horizontal: AppSpacing.lg),
              child: _SectionTitle('Call Notes & Summary / ملاحظات المكالمة'),
            ),
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.symmetric(horizontal: AppSpacing.lg),
              child: Row(
                children: [
                  for (final (i, tpl) in _quickNoteTemplates.indexed) ...[
                    if (i > 0) const SizedBox(width: 6),
                    ActionChip(
                      label: Text(tpl, style: text.labelMedium?.copyWith(fontSize: 12)),
                      onPressed: () => _appendQuickNote(tpl),
                      backgroundColor: p.muted,
                      side: BorderSide.none,
                      shape: const StadiumBorder(),
                      materialTapTargetSize: MaterialTapTargetSize.padded, // 48 px to tap, slimmer to look at
                    ),
                  ],
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: AppSpacing.lg),
              child: TextField(
                controller: _notesController,
                minLines: 1,
                maxLines: 3,
                style: text.bodyMedium,
                decoration: InputDecoration(
                  hintText: _noteRequired
                      ? tr('Write what happened (required)…', 'اكتب إيه اللي حصل (إجباري)…')
                      : 'Write call summary, unit preferences, budget feedback…',
                  hintStyle: text.bodyMedium?.copyWith(color: p.subtext),
                  hintMaxLines: 1,
                  filled: true,
                  fillColor: p.muted,
                  contentPadding: const EdgeInsets.symmetric(horizontal: AppSpacing.md, vertical: 14),
                ),
              ),
            ),
            const SizedBox(height: AppSpacing.md),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: AppSpacing.lg),
              child: ValueListenableBuilder<TextEditingValue>(
                valueListenable: _notesController,
                builder: (context, note, _) {
                  final blocked = _noteRequired && note.text.trim().isEmpty;
                  return ElevatedButton.icon(
                    onPressed: (_isSubmitting || blocked) ? null : _submit,
                    style: ElevatedButton.styleFrom(
                      minimumSize: const Size.fromHeight(52),
                      textStyle: text.labelLarge,
                    ),
                    icon: _isSubmitting
                        ? SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2, color: p.subtext),
                          )
                        : const Icon(LucideIcons.checkCircle2, size: 18),
                    label: Text(_isSubmitting ? 'Saving Action...' : 'Save Action'),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }

  // ── Payment calculator ──────────────────────────────────────────────────────

  Widget _buildInlinePaymentCalculator(AppPalette p) {
    final text = context.text;
    Widget field(TextEditingController controller, String label) => TextField(
          controller: controller,
          keyboardType: TextInputType.number,
          style: text.bodyMedium,
          decoration: InputDecoration(
            labelText: label,
            isDense: true,
            contentPadding: const EdgeInsets.symmetric(horizontal: AppSpacing.md, vertical: 14),
          ),
        );

    return Container(
      padding: const EdgeInsets.all(AppSpacing.md),
      decoration: BoxDecoration(color: p.muted, borderRadius: BorderRadius.circular(AppRadius.md)),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const _SectionTitle('Quick Payment Plan Estimate', icon: LucideIcons.calculator),
          const SizedBox(height: AppSpacing.md),
          Row(
            children: [
              Expanded(flex: 4, child: field(_calcPriceCtrl, 'Total EGP')),
              const SizedBox(width: AppSpacing.sm),
              Expanded(flex: 3, child: field(_calcDownPctCtrl, 'Down %')),
              const SizedBox(width: AppSpacing.sm),
              Expanded(flex: 3, child: field(_calcYearsCtrl, 'Years')),
            ],
          ),
          const SizedBox(height: AppSpacing.md),
          ListenableBuilder(
            listenable: Listenable.merge([_calcPriceCtrl, _calcDownPctCtrl, _calcYearsCtrl]),
            builder: (context, _) {
              final total = double.tryParse(_calcPriceCtrl.text.replaceAll(',', '')) ?? 0;
              final downPct = double.tryParse(_calcDownPctCtrl.text) ?? 10;
              final years = double.tryParse(_calcYearsCtrl.text) ?? 8;

              final downAmount = total * (downPct / 100);
              final remaining = (total - downAmount).clamp(0.0, double.infinity);
              final monthly = years > 0 ? remaining / (years * 12) : 0.0;
              final quarterly = monthly * 3;

              return Row(
                children: [
                  Expanded(child: _CalcMetric('Down Payment', CurrencyFormatter.formatCompact(downAmount))),
                  Expanded(child: _CalcMetric('Monthly', CurrencyFormatter.formatCompact(monthly))),
                  Expanded(child: _CalcMetric('Quarterly', CurrencyFormatter.formatCompact(quarterly))),
                ],
              );
            },
          ),
        ],
      ),
    );
  }
}

/// Lifts its child above the keyboard (or the system navigation bar). On its own so that the keyboard animation
/// only moves the sheet instead of rebuilding it on every frame.
class _KeyboardPadding extends StatelessWidget {
  final Widget child;
  const _KeyboardPadding({required this.child});

  @override
  Widget build(BuildContext context) => Padding(
        padding: EdgeInsets.only(
          bottom: MediaQuery.viewInsetsOf(context).bottom + MediaQuery.paddingOf(context).bottom,
        ),
        child: child,
      );
}

class _SectionTitle extends StatelessWidget {
  final String title;
  final IconData? icon;
  const _SectionTitle(this.title, {this.icon});

  @override
  Widget build(BuildContext context) {
    final label = Text(
      title,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: context.text.labelMedium,
    );
    if (icon == null) return label;
    return Row(
      children: [
        Icon(icon, size: 16, color: context.palette.subtext),
        const SizedBox(width: 6),
        Expanded(child: label),
      ],
    );
  }
}

/// "→ Following Up": the stage the lead gets on save, in the same colours as the stage pills elsewhere.
class _StageBadge extends StatelessWidget {
  final String stage;
  const _StageBadge({required this.stage});

  @override
  Widget build(BuildContext context) {
    final tone = AppColors.stageTone(stage, isDark: context.isDark);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(color: tone.bg, borderRadius: BorderRadius.circular(AppRadius.pill)),
      child: Text(
        '→ $stage',
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: context.text.labelSmall?.copyWith(color: tone.text, letterSpacing: 0, fontWeight: FontWeight.w700),
      ),
    );
  }
}

class _OutcomeTile extends StatelessWidget {
  final _CallOutcomeOption option;
  final bool selected;
  final VoidCallback onTap;
  const _OutcomeTile({required this.option, required this.selected, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final p = context.palette;
    final text = context.text;
    return Semantics(
      button: true,
      selected: selected,
      inMutuallyExclusiveGroup: true,
      child: Material(
        color: selected ? Color.alphaBlend(option.color.withAlpha(context.isDark ? 46 : 28), p.card) : p.muted,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(AppRadius.sm),
          side: BorderSide(color: selected ? option.color : Colors.transparent, width: 1.5),
        ),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onTap,
          child: SizedBox(
            height: MediaQuery.textScalerOf(context).scale(48).clamp(48.0, 96.0),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10),
              child: Row(
                children: [
                  Icon(option.icon, size: 18, color: option.color),
                  const SizedBox(width: AppSpacing.sm),
                  Expanded(
                    child: Column(
                      mainAxisAlignment: MainAxisAlignment.center,
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          option.label,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: text.labelMedium?.copyWith(
                            letterSpacing: 0,
                            fontWeight: selected ? FontWeight.w700 : FontWeight.w600,
                          ),
                        ),
                        Text(
                          option.labelAr,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: text.labelSmall?.copyWith(letterSpacing: 0, fontWeight: FontWeight.w500),
                        ),
                      ],
                    ),
                  ),
                  if (selected) Icon(LucideIcons.checkCircle2, size: 16, color: option.color),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// One choice of an equal-width row (channel, date presets).
class _Segment extends StatelessWidget {
  final String label;
  final bool selected;
  final VoidCallback onTap;
  const _Segment({required this.label, required this.selected, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final p = context.palette;
    return Semantics(
      button: true,
      selected: selected,
      inMutuallyExclusiveGroup: true,
      child: Material(
        color: selected ? p.accent : p.muted,
        borderRadius: BorderRadius.circular(AppRadius.sm),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onTap,
          child: Container(
            height: AppSpacing.tap,
            alignment: Alignment.center,
            padding: const EdgeInsets.symmetric(horizontal: AppSpacing.xs),
            child: FittedBox(
              fit: BoxFit.scaleDown,
              child: Text(label, style: context.text.labelMedium?.copyWith(color: selected ? p.onAccent : p.text)),
            ),
          ),
        ),
      ),
    );
  }
}

class _PickerButton extends StatelessWidget {
  final IconData icon;
  final String label;
  final VoidCallback onTap;
  const _PickerButton({required this.icon, required this.label, required this.onTap});

  @override
  Widget build(BuildContext context) => OutlinedButton(
        onPressed: onTap,
        style: OutlinedButton.styleFrom(
          padding: const EdgeInsets.symmetric(horizontal: AppSpacing.sm),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(AppRadius.sm)),
        ),
        child: FittedBox(
          fit: BoxFit.scaleDown,
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(icon, size: 16, color: context.palette.subtext),
              const SizedBox(width: 6),
              Text(label, style: context.text.labelMedium),
            ],
          ),
        ),
      );
}

class _CalcMetric extends StatelessWidget {
  final String label;
  final String value;
  const _CalcMetric(this.label, this.value);

  @override
  Widget build(BuildContext context) => Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(label, style: context.text.labelSmall?.copyWith(letterSpacing: 0)),
          const SizedBox(height: AppSpacing.xxs),
          Text(value, style: context.text.titleSmall?.copyWith(color: context.palette.accent)),
        ],
      );
}
