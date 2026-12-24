import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:brokly_mobile/core/theme/app_theme.dart';
import 'package:brokly_mobile/data/models/lead_model.dart';
import 'package:brokly_mobile/data/services/call_logs_service.dart';
import 'package:brokly_mobile/data/services/pending_call_saves.dart';
import 'package:brokly_mobile/features/leads/widgets/log_call_dialog.dart';
import 'package:brokly_mobile/state/leads_provider.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:intl/intl.dart' show DateFormat;
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

/// Made-up lead; nothing here talks to a server (the client points at a closed local port and nobody is signed in,
/// so every save stays in the on-phone queue, exactly like a call logged without a connection).
final _lead = LeadModel.fromJson(const {
  'id': 'demo-lead',
  'name': 'Demo Client',
  'phone': '+20 100 000 0000',
  'project': 'Palm Gardens',
  'status': 'Fresh Leads',
});

DeviceCallMetadata _deviceCall({String outcome = 'Answered', int seconds = 95}) => DeviceCallMetadata(
      durationSeconds: seconds,
      timestamp: DateTime(2026, 1, 5, 14, 20, 5),
      detectedOutcome: outcome,
      direction: 'outgoing',
      callTypeLabel: 'Outgoing',
      clientRef: 'demo-ref',
    );

final _queueFile = File('${Directory.systemTemp.path}/brokly_pending_call_saves.json');
final _save = find.widgetWithText(ElevatedButton, 'Save Action');

Future<void> _open(
  WidgetTester tester, {
  Size size = const Size(412, 892),
  double textScale = 1,
  bool postCall = true,
  String channel = 'Call',
  Future<DeviceCallMetadata?>? metadata,
  ThemeData? theme,
  TextDirection direction = TextDirection.ltr,
}) async {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = size;
  tester.platformDispatcher.textScaleFactorTestValue = textScale;
  addTearDown(tester.view.reset);
  addTearDown(tester.platformDispatcher.clearAllTestValues);

  await tester.pumpWidget(
    ChangeNotifierProvider(
      create: (_) => LeadsProvider(),
      child: MaterialApp(
        theme: theme ?? AppTheme.lightTheme,
        builder: (_, child) => Directionality(textDirection: direction, child: child!),
        home: Scaffold(
          body: Builder(
            builder: (context) => TextButton(
              onPressed: () => LogCallDialog.show(
                context,
                lead: _lead,
                initialChannel: channel,
                isPostCallPopup: postCall,
                metadataFuture: metadata,
              ),
              child: const Text('open'),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.text('open'));
  await tester.pumpAndSettle();
}

Future<void> _tapVisible(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pumpAndSettle();
  await tester.tap(finder);
  await tester.pumpAndSettle();
}

/// The saves waiting on the phone. The queue writes with real file IO, which only advances inside runAsync.
Future<List<dynamic>> _queued(WidgetTester tester) async {
  for (var i = 0; i < 40; i++) {
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 25)));
    await tester.pump();
    if (_queueFile.existsSync()) {
      try {
        return jsonDecode(_queueFile.readAsStringSync()) as List<dynamic>;
      } on FormatException {
        continue; // half-written
      }
    }
  }
  return const [];
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  String? existingQueue;

  setUpAll(() async {
    if (_queueFile.existsSync()) existingQueue = _queueFile.readAsStringSync();
    SharedPreferences.setMockInitialValues({});
    await Supabase.initialize(
      url: 'http://127.0.0.1:9',
      // ignore: deprecated_member_use
      anonKey: 'test',
      authOptions: const FlutterAuthClientOptions(
        localStorage: EmptyLocalStorage(),
        detectSessionInUri: false,
        autoRefreshToken: false,
      ),
    );
  });

  tearDownAll(() async {
    // Windows can hold the file for a moment after the queue's last write.
    for (var i = 0; i < 20; i++) {
      try {
        if (existingQueue != null) {
          _queueFile.writeAsStringSync(existingQueue!);
        } else if (_queueFile.existsSync()) {
          _queueFile.deleteSync();
        }
        return;
      } on FileSystemException {
        await Future<void>.delayed(const Duration(milliseconds: 100));
      }
    }
  });

  testWidgets('every element of the popup is there', (tester) async {
    await _open(tester, metadata: Future.value(_deviceCall()));

    for (final label in [
      'Post-Call Summary', '→ Following Up', 'Demo Client', //
      'Answered', 'No Answer', 'No Answer At All', 'Interested', 'Follow-up', 'Follow Up After Meeting',
      'Schedule Meeting', 'Not Interested', 'Wrong Phone', 'Closed Number', 'Won Deal',
      'تم الرد', 'لم يتم الرد', 'لا يوجد رد نهائياً', 'مهتم', 'متابعة', 'اجتماع', 'متابعة بعد الاجتماع',
      'تحديد موعد', 'معاينة موقع', 'غير مهتم', 'رقم خاطئ', 'رقم مغلق', 'صفقة ناجحة',
      'Call', 'WhatsApp', 'Payment Calc', 'Call Duration', '1m 35s',
      'Sent Brochure via WhatsApp', 'Requested callback tomorrow', 'Interested in payment plan',
      'Discussed residential units', 'Busy — call back later', 'Save Action',
    ]) {
      expect(find.text(label), findsOneWidget, reason: label);
    }
    // Both an outcome and a channel.
    expect(find.text('Meeting'), findsNWidgets(2));
    expect(find.text('Site Visit'), findsNWidgets(2));
    expect(find.textContaining('+20 100 000 0000'), findsOneWidget);
    expect(find.textContaining('Project: Palm Gardens'), findsOneWidget);
    expect(find.textContaining('Device Call Synced: Outgoing (Answered) • 95s'), findsOneWidget);
    expect(find.byType(Slider), findsOneWidget);

    await _tapVisible(tester, find.text('Interested'));
    for (final label in ['Schedule Next Follow-up', 'Skip', 'Today', 'Tomorrow', 'In 2 Days', 'Next Week', '11:00 AM']) {
      expect(find.text(label), findsOneWidget, reason: label);
    }

    await _tapVisible(tester, find.text('Payment Calc'));
    for (final label in ['Hide Calc', 'Quick Payment Plan Estimate', 'Total EGP', 'Down %', 'Years', 'Down Payment', 'Monthly', 'Quarterly']) {
      expect(find.text(label), findsOneWidget, reason: label);
    }
  });

  testWidgets('opened by hand it is a touchpoint, and only a call has a duration', (tester) async {
    await _open(tester, postCall: false, channel: 'WhatsApp');
    expect(find.text('Log Touchpoint'), findsOneWidget);
    expect(find.byType(Slider), findsNothing);
    await _tapVisible(tester, find.text('Call'));
    expect(find.byType(Slider), findsOneWidget);
  });

  testWidgets('Save needs a note; quick notes add up', (tester) async {
    await _open(tester);
    expect(tester.widget<ElevatedButton>(_save).onPressed, isNull);

    await tester.enterText(find.byType(TextField), '   ');
    await tester.pump();
    expect(tester.widget<ElevatedButton>(_save).onPressed, isNull);

    await tester.enterText(find.byType(TextField), '');
    final quickNote = find.widgetWithText(ActionChip, 'Sent Brochure via WhatsApp');
    await tester.tap(quickNote);
    await tester.pump();
    await tester.tap(quickNote);
    await tester.pump();
    expect(find.text('Sent Brochure via WhatsApp • Sent Brochure via WhatsApp'), findsOneWidget);
    expect(tester.widget<ElevatedButton>(_save).onPressed, isNotNull);
  });

  testWidgets('the late device call fills in, but never overrides what the agent chose', (tester) async {
    final untouched = Completer<DeviceCallMetadata?>();
    await _open(tester, metadata: untouched.future);
    expect(find.text('1m 0s'), findsOneWidget);
    untouched.complete(_deviceCall(outcome: 'No Answer', seconds: 0));
    await tester.pumpAndSettle();
    expect(find.text('→ No Answer'), findsOneWidget);
    expect(find.text('0m 0s'), findsOneWidget);

    final touched = Completer<DeviceCallMetadata?>();
    await tester.pumpWidget(const SizedBox());
    await _open(tester, metadata: touched.future);
    await tester.tap(find.text('Not Interested'));
    await tester.pumpAndSettle();
    final before = tester.getTopLeft(find.text('Answered'));
    touched.complete(_deviceCall(outcome: 'No Answer'));
    await tester.pumpAndSettle();
    expect(find.text('→ Not Interested'), findsOneWidget);
    expect(tester.getTopLeft(find.text('Answered')), before, reason: 'tiles must not move under the finger');
  });

  testWidgets('outcome, quick note, Save: one tap each, no scrolling, on a small phone', (tester) async {
    await _open(tester, size: const Size(360, 640));
    expect(find.text('No Answer').hitTestable(), findsOneWidget);
    expect(find.text('Sent Brochure via WhatsApp').hitTestable(), findsOneWidget);
    expect(_save.hitTestable(), findsOneWidget);
  });

  testWidgets('note and Save stay above the keyboard, and typing survives the layout change', (tester) async {
    await _open(tester, size: const Size(360, 640));
    await tester.tap(find.byType(TextField));
    await tester.pump();
    await tester.enterText(find.byType(TextField), 'Asked for the plan');
    tester.view.viewInsets = const FakeViewPadding(bottom: 270);
    await tester.pumpAndSettle();
    expect(tester.getBottomLeft(_save).dy, lessThanOrEqualTo(640 - 270));
    expect(_save.hitTestable(), findsOneWidget);
    expect(find.text('Asked for the plan').hitTestable(), findsOneWidget);
    expect(tester.widget<EditableText>(find.byType(EditableText)).focusNode.hasFocus, isTrue);

    // Landscape with the keyboard: even the pinned part has to scroll; the text and focus must survive that too.
    tester.view.physicalSize = const Size(760, 360);
    tester.view.viewInsets = const FakeViewPadding(bottom: 190);
    await tester.pumpAndSettle();
    expect(find.text('Asked for the plan'), findsOneWidget);
    expect(tester.widget<EditableText>(find.byType(EditableText)).focusNode.hasFocus, isTrue);
  });

  testWidgets('no overflow: small phone, large text, dark, right-to-left', (tester) async {
    for (final scale in [1.0, 1.3, 2.0]) {
      await tester.pumpWidget(const SizedBox());
      await _open(
        tester,
        size: const Size(320, 568),
        textScale: scale,
        theme: AppTheme.darkTheme,
        direction: TextDirection.rtl,
        metadata: Future.value(_deviceCall()),
      );
      await _tapVisible(tester, find.text('Interested'));
      await _tapVisible(tester, find.text('Payment Calc'));
      expect(tester.takeException(), isNull, reason: 'text scale $scale');
    }
  });

  testWidgets('a double tap on Save stores one call, with the data that was entered', (tester) async {
    final deviceCall = Completer<DeviceCallMetadata?>();
    await _open(tester, metadata: deviceCall.future);
    await tester.tap(find.text('Interested'));
    await tester.tap(find.text('Sent Brochure via WhatsApp'));
    await tester.pumpAndSettle();

    await tester.tap(_save);
    await tester.tap(_save);
    await tester.pump();
    expect(find.text('Saving Action...'), findsOneWidget, reason: 'instant feedback');

    // Neither the back button nor the X may throw the entry away while it is being saved.
    await tester.binding.handlePopRoute();
    await tester.pump();
    expect(find.byType(LogCallDialog), findsOneWidget);

    deviceCall.complete(_deviceCall());
    final queued = await _queued(tester);
    await tester.pumpAndSettle();
    expect(find.byType(LogCallDialog), findsNothing);

    expect(queued, hasLength(1));
    expect(PendingCallSaves.instance.pendingCount.value, 1, reason: 'kept on the phone, not lost');
    final item = queued.single as Map<String, dynamic>;
    final call = item['call'] as Map<String, dynamic>;
    final tomorrow = DateTime.now().add(const Duration(days: 1));
    expect(item['leadId'], 'demo-lead');
    expect(item['stage'], 'Interested');
    expect(item['followUpDate'], DateFormat('yyyy-MM-dd').format(tomorrow));
    expect(item['followUpTime'], '11:00');
    expect(call['outcome'], 'Interested');
    expect(call['channel'], 'Call');
    expect(call['notes'], 'Sent Brochure via WhatsApp');
    expect(call['duration_seconds'], 95);
    expect(call['client_ref'], 'demo-ref');

    // Let the queue finish its writes, so the file is closed before it is cleaned up.
    for (var i = 0; i < 10; i++) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
      await tester.pump();
    }
  });
}
