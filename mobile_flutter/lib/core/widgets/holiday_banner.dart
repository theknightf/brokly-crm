import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';
import 'package:shared_preferences/shared_preferences.dart';
import '../theme/app_spacing.dart';
import '../utils/tr.dart';

/// The holiday decoration shows itself from 20 December to 7 January every year, then disappears on its own.
/// Keep the dates and the wording in step with the website's src/lib/holiday.ts and HolidayBanner.tsx.
/// Returns the season's id (the year its December falls in), or null outside the season.
String? holidaySeason(DateTime now) {
  if (now.month == 12 && now.day >= 20) return '${now.year}';
  if (now.month == 1 && now.day <= 7) return '${now.year - 1}';
  return null;
}

/// Santa, snowy houses and a greeting. Only in season; the X hides it on this phone until next year.
class HolidayBanner extends StatefulWidget {
  /// Fixed date for tests; the real date otherwise.
  final DateTime? now;

  const HolidayBanner({super.key, this.now});

  @override
  State<HolidayBanner> createState() => _HolidayBannerState();
}

class _HolidayBannerState extends State<HolidayBanner> {
  static const _green = Color(0xFF14532D);
  static const _hiddenKey = 'holiday_hidden_season';

  String? _season;

  @override
  void initState() {
    super.initState();
    final season = holidaySeason(widget.now ?? DateTime.now());
    if (season != null) _showUnlessHidden(season);
  }

  Future<void> _showUnlessHidden(String season) async {
    String? hidden;
    try {
      hidden = (await SharedPreferences.getInstance()).getString(_hiddenKey);
    } catch (_) {}
    if (mounted && hidden != season) setState(() => _season = season);
  }

  Future<void> _hide() async {
    final season = _season;
    if (season == null) return;
    setState(() => _season = null);
    try {
      await (await SharedPreferences.getInstance()).setString(_hiddenKey, season);
    } catch (_) {}
  }

  @override
  Widget build(BuildContext context) {
    if (_season == null) return const SizedBox.shrink();
    final rtl = Directionality.of(context) == TextDirection.rtl;

    return Padding(
      padding: const EdgeInsets.only(bottom: AppSpacing.lg),
      child: ClipRRect(
        borderRadius: AppRadius.card,
        child: Container(
          constraints: const BoxConstraints(minHeight: 160),
          decoration: const BoxDecoration(
            color: _green,
            image: DecorationImage(
              image: AssetImage('assets/holiday/scene.png'),
              // Pixel art at 8 image pixels per art pixel, drawn at 4 (960x240 -> 480x120).
              scale: 2,
              alignment: Alignment.bottomLeft,
              repeat: ImageRepeat.repeatX,
            ),
          ),
          child: Stack(
            children: [
              Padding(
                // Room for Santa beside the text and for the houses under it.
                padding: const EdgeInsetsDirectional.only(end: 150, bottom: 72),
                child: ColoredBox(
                  // Solid behind the text, so no star or snowflake sits under the words.
                  color: _green,
                  child: Padding(
                    padding: const EdgeInsetsDirectional.only(start: AppSpacing.lg, top: AppSpacing.lg),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          tr('Happy holidays', 'كل سنة وانتوا طيبين'),
                          style: const TextStyle(fontSize: 18, height: 1.3, fontWeight: FontWeight.w800, color: Colors.white),
                        ),
                        const SizedBox(height: AppSpacing.xxs),
                        Text(
                          tr('Wishing you a new year full of closed deals', 'سنة جديدة كلها صفقات ناجحة'),
                          style: const TextStyle(fontSize: 13, height: 1.35, color: Color(0xE6FFFFFF)),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
              PositionedDirectional(
                end: 24,
                bottom: 4,
                child: ExcludeSemantics(
                  child: Transform.flip(
                    flipX: rtl,
                    child: Image.asset('assets/holiday/santa.png', width: 124, height: 132),
                  ),
                ),
              ),
              PositionedDirectional(
                top: 0,
                end: 0,
                child: IconButton(
                  onPressed: _hide,
                  tooltip: tr('Hide greeting', 'إخفاء التهنئة'),
                  constraints: const BoxConstraints(minWidth: AppSpacing.tap, minHeight: AppSpacing.tap),
                  icon: const Icon(LucideIcons.x, size: 18, color: Colors.white),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
