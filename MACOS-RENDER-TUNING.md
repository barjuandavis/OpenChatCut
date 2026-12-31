# Render worker test on an Apple M4 Max

This document gives the results of a test with different numbers of render workers. A render worker is a browser page that draws video frames during an export.

> [!NOTE]
> These results come from an earlier version with Remotion 4.0.509. FFmpeg can now render a simple timeline directly, without render workers. Do the test again before you use these values.

A hardware encoder makes only the last part of the export faster. The export must also decode the source and draw the frames. Too many workers can make these parts slower.

## Test conditions

| Item | Value |
|---|---|
| Computer | Apple M4 Max, 16 CPU cores, 64 GiB of memory |
| Source commit | `b3747ca6` |
| Encoder | VideoToolbox H.264 at 80 Mbps |
| Output | 3840 × 2160 at 60 frames per second |
| Source clips | 4K HEVC at 59.94 frames per second and approximately 100 Mbps |
| Playback rate | 1.494 for segment A and 1.579 for segment B |
| Source location | External disk |

The two timelines contained only video. They had no titles, effects, or sound. Each time includes the browser start, the frame render, and the last encode. It does not include the bundle build.

## Results

Test 1 compared the automatic value with lower values. The automatic value on this computer was 13.

| Segment | Workers | Time | Second time |
|---|---:|---:|---:|
| A (120 frames) | 13 | 14.03 s | 11.69 s |
| A (120 frames) | 8 | 9.41 s | Not measured |
| A (120 frames) | 4 | 8.39 s | Not measured |
| B (180 frames) | 13 | 13.02 s | Not measured |
| B (180 frames) | 4 | 9.62 s | 9.56 s |

With 4 workers, the export time was 26% to 28% less than with 13 workers. This comparison does not include the first export of segment A. Segment A had the same decoded frames for each number of workers, at a scale of 960 × 540.

Test 2 used the same segments with fewer workers.

| Segment | 1 worker | 2 workers | 4 workers |
|---|---:|---:|---:|
| A | 12.62 s | 10.25 s | 9.92 s |
| B | 15.30 s | 11.74 s | 11.38 s |

One worker was slower than two or four workers. The difference between two and four workers was approximately 3%.

A full project of 3,701 frames (61.68 seconds) had music and a credit overlay. With 4 workers, its export time was 241.30 seconds. There is no measurement of this project with a different number of workers.

## Limits of the test

- The test used short segments and one computer.
- The best value can be different for long timelines, effects, titles, sound, and other disks.
- There was no test on Windows or Linux.
- The results do not show that 4 workers is the best value for all Mac computers.

## Do the test on your computer

1. Select a part of your timeline that has typical motion and effects.
2. Stop the development server.
3. Start the server with the automatic value.

   ```bash
   npm run dev
   ```

4. Export the part.
5. Record the time.
6. Stop the server.
7. Start the server with 4 workers.

   ```bash
   OPENCHATCUT_RENDER_CONCURRENCY=4 npm run dev
   ```

8. Export the same part with the same settings.
9. Record the time.
10. Do steps 2 to 9 again.
11. Compare the times.
12. Examine the picture and the sound of each file.

Do not run other exports during the test. To use the automatic value again, start the server without the variable.

Remotion also tells you to measure this value. Refer to [Remotion performance](https://www.remotion.dev/docs/performance#concurrency).
