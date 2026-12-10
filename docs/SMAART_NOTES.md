# Smaart notes

Findings about how Smaart handles `.crv` target curves. Keep this up to date.

## Known (Rational Acoustics support article, "How to Create and Import Target Curve Files")
- **Two kinds of target curve:** spectrum and transfer function. A file is a TF curve when its header contains `Type: TF`. Without `Type`, it is read as a spectrum curve.
- **TF requirements:** TF target curves need measurement-capable Smaart 9.4 or later, or Smaart Data Modeler. Smaart RTA can't import TF curves.
- **Data:** tab-separated `frequency<TAB>dB`. Spaces or commas can crash Smaart. At least 2 points. One blank line between the header and the data.
- **`Line`:** thickness from 1 to 5. **`Show`:** 0 or 1. **`Tolerance`:** ±dB drawn as a shaded band. **`Offset`:** y offset normalised to 1 kHz.
- **Spectrum curves** need `Band` (1, 3, 6, 12, 24 or 48) and are locked to SPL values.
- **File extension:** the file must be `.crv`. Watch out for `.crv.txt` on macOS.
- **Creating curves in Smaart:** from 9.5, a trace can be right-clicked and exported as a target curve.

## Observed by the user
- A `.crv` doesn't need to list every value: Smaart draws a straight line between two points (2026-11-10). Whether that line is straight against log frequency (as on screen) or against linear frequency isn't confirmed. See "Breakpoints only" in SPEC §3.4.

## Observed in the user's files
- **Header order:** `Line, Color, Show, Type, Tolerance, UseTolerance`. CRLF line endings. Values have 6 decimals.
- **`UseTolerance`:** present in the user's files but not mentioned in the article.
- **Exponent notation:** not known whether Smaart reads a value such as `1e+21`, and none of the user's files has one. The app never writes one: export is blocked for any value of 1e15 or more (SPEC §5.1).
- **Colour:** `Color: ffff0000` draws red. **Confirmed AARRGGBB** (2026-11-10): `ff00ff00` draws green and `ff0000ff` draws blue in Smaart.

## ASCII trace export (`.txt`)
Layout copied from a Smaart "export ASCII" file of a transfer function trace (user's `Show.txt`, 2026-11-10):
- CRLF on every line, including one after the last row. No blank lines. Tabs between columns.
- Line 1: TAB, trace name, TAB, TAB.
- Line 2: `Frequency (Hz)`, `Magnitude (dB)`, `Phase (degrees)`, `Coherence` (tab-separated).
- Rows: frequency with 6 decimals, then magnitude, phase and coherence with 2 decimals. Bins Smaart hasn't measured are written as `*` in all three data columns. They can come first (the lowest bins) or between measured rows. Download trace with target writes these lines back unchanged in their places (SPEC §10), so the file keeps every bin. The second row of a repeated frequency is the exception: it gets the same magnitude change as the first row there.
- Frequencies in a measured trace follow Smaart's multi-time-window bins (1.464844 Hz steps at the bottom, widening upwards). Our export writes the curve's own output grid instead.
- Our target-curve export writes phase `0.00` and coherence `1.00`. Not yet tested by loading it anywhere.

## Binary trace files (`.trf`)
Not supported. A `.trf` is a proprietary binary measurement file (`JACKREF!` header, device and channel names, then blocks of 16,384 doubles) and its frequency mapping isn't known. Use the `.crv` target or the ASCII export instead.

## Colour-test procedure
1. Generate the files (already in the repo): `node scripts/make_colour_tests.mjs` writes `reference/manual/colour_test_green.crv` (`Color: ff00ff00`, flat +6 dB) and `colour_test_blue.crv` (`Color: ff0000ff`, flat −6 dB).
2. In Smaart (9.4+, measurement edition), import both as TF target curves.
3. Expected: the +6 dB curve is **green** and the −6 dB curve is **blue**. If they come out red/other or swapped, the byte order is not AARRGGBB: fix the mapping in `pickerToSmaart` / `smaartToPicker` in `js/formats/smaart.js` and its tests.
4. Record the result in the checklist below.

## To confirm (manual test)
- [x] Load `reference/manual/colour_test_green.crv` (`ff00ff00`) and `colour_test_blue.crv` (`ff0000ff`) in Smaart. Expected: green and blue. Actual: green and blue (confirmed by the user, 2026-11-10).
- [ ] Does Smaart accept 1/24-octave (or denser) TF curves without lag? ___
- [ ] Is `Offset` respected on import, and how does it combine with the curve data? ___
- [ ] What does Smaart do outside the curve's first and last points (hold the end values, or not draw)? ___
