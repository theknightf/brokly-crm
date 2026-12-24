import 'package:brokly_mobile/core/widgets/holiday_banner.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

Widget _app(DateTime now, {TextDirection dir = TextDirection.ltr, double scale = 1}) => MaterialApp(
      home: MediaQuery(
        data: MediaQueryData(textScaler: TextScaler.linear(scale)),
        child: Directionality(
          textDirection: dir,
          child: Scaffold(body: ListView(children: [HolidayBanner(key: ValueKey(now), now: now)])),
        ),
      ),
    );

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('season runs from 20 December to 7 January', () {
    expect(holidaySeason(DateTime(2026, 12, 19, 23, 59)), isNull);
    expect(holidaySeason(DateTime(2026, 12, 20)), '2026');
    expect(holidaySeason(DateTime(2027, 1, 7, 23, 59)), '2026');
    expect(holidaySeason(DateTime(2027, 1, 8)), isNull);
  });

  testWidgets('shows in season only', (tester) async {
    await tester.pumpWidget(_app(DateTime(2026, 12, 25)));
    await tester.pumpAndSettle();
    expect(find.text('Happy holidays'), findsOneWidget);

    await tester.pumpWidget(_app(DateTime(2027, 2, 1)));
    await tester.pumpAndSettle();
    expect(find.text('Happy holidays'), findsNothing);
  });

  testWidgets('X hides it for the whole season, and it returns next year', (tester) async {
    await tester.pumpWidget(_app(DateTime(2026, 12, 25)));
    await tester.pumpAndSettle();
    await tester.tap(find.byType(IconButton));
    await tester.pumpAndSettle();
    expect(find.text('Happy holidays'), findsNothing);

    await tester.pumpWidget(_app(DateTime(2027, 1, 3)));
    await tester.pumpAndSettle();
    expect(find.text('Happy holidays'), findsNothing);

    await tester.pumpWidget(_app(DateTime(2027, 12, 21)));
    await tester.pumpAndSettle();
    expect(find.text('Happy holidays'), findsOneWidget);
  });

  testWidgets('fits small phones, large text and RTL', (tester) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(320, 640);
    addTearDown(tester.view.reset);
    for (final dir in TextDirection.values) {
      for (final scale in [1.0, 1.3, 2.0]) {
        await tester.pumpWidget(_app(DateTime(2026, 12, 25), dir: dir, scale: scale));
        await tester.pumpAndSettle();
        expect(tester.takeException(), isNull, reason: '$dir at $scale');
      }
    }
  });
}
