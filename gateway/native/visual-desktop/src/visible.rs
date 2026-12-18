//! Paint only our own newly created, disabled, nonactivating STATIC window.
//! No desktop DC, input, user content or capture fallback.
use super::*;
use windows::Win32::{
    Foundation::{COLORREF, HWND, RECT},
    Graphics::Gdi::{
        BeginPaint, CreateSolidBrush, DeleteObject, EndPaint, FillRect, GdiFlush, InvalidateRect,
        PAINTSTRUCT,
    },
    UI::WindowsAndMessaging::{
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SetWindowPos,
    },
};

// In RGB, row-major; muted tones make this a brief, non-flashing test.
const RGB: [[u8; 3]; 4] = [[44, 72, 98], [168, 115, 76], [78, 137, 124], [119, 82, 132]];

fn rect(index: usize) -> RECT {
    let left = index as i32 % 2 * (WIDTH / 2);
    let top = index as i32 / 2 * (HEIGHT / 2);
    RECT {
        left,
        top,
        right: left + WIDTH / 2,
        bottom: top + HEIGHT / 2,
    }
}

#[derive(Clone, Copy)]
pub(super) enum Pattern {
    Original,
    #[cfg(feature = "owned-lifecycle")]
    Mirrored,
    #[cfg(feature = "owned-lifecycle")]
    Cover,
}

impl Pattern {
    fn color(self, i: usize) -> [u8; 3] {
        match self {
            Self::Original => RGB[i],
            #[cfg(feature = "owned-lifecycle")]
            Self::Mirrored => RGB[i ^ 1],
            #[cfg(feature = "owned-lifecycle")]
            Self::Cover => [49, 54, 60],
        }
    }
}

pub(super) fn present(hwnd: HWND) -> Result<()> {
    redraw(hwnd, Pattern::Original)
}

pub(super) fn redraw(hwnd: HWND, pattern: Pattern) -> Result<()> {
    unsafe {
        SetWindowPos(
            hwnd,
            None,
            0,
            0,
            0,
            0,
            SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
        )
        .map_err(|e| Failure::Wgc("show", e.code().0))?;
        if !InvalidateRect(Some(hwnd), None, false).as_bool() {
            return Err(Failure::Unavailable);
        }
    }
    paint_pattern(hwnd, pattern)
}

pub(super) fn paint(hwnd: HWND) -> Result<()> {
    paint_pattern(hwnd, Pattern::Original)
}

pub(super) fn paint_pattern(hwnd: HWND, pattern: Pattern) -> Result<()> {
    unsafe {
        let mut ps = PAINTSTRUCT::default();
        let dc = BeginPaint(hwnd, &mut ps);
        if dc.is_invalid() {
            return Err(Failure::Unavailable);
        }
        let result = (|| {
            for i in 0..4 {
                #[cfg(feature = "owned-lifecycle")]
                if i > 0 && matches!(pattern, Pattern::Cover) {
                    break;
                }
                let [r, g, b] = pattern.color(i);
                let brush = CreateSolidBrush(COLORREF(u32::from_le_bytes([r, g, b, 0])));
                if brush.is_invalid() {
                    return Err(Failure::Unavailable);
                }
                let painted = FillRect(dc, &rect(i), brush);
                if !DeleteObject(brush.into()).as_bool() {
                    return Err(Failure::Cleanup);
                }
                if painted == 0 {
                    return Err(Failure::Unavailable);
                }
            }
            if !GdiFlush().as_bool() {
                return Err(Failure::Unavailable);
            }
            Ok(())
        })();
        if !EndPaint(hwnd, &ps).as_bool() {
            return Err(Failure::Cleanup);
        }
        result
    }
}

// Validate 9x9 interior patches, not just nonuniformity or byte length.
// Pixel values, raw buffers and handles never cross the worker boundary.
pub(super) fn verify(bgra: &[u8]) -> Result<bool> {
    if bgra.len() != FRAME_BYTES {
        return Err(Failure::Bounds);
    }
    for (i, [r, g, b]) in RGB.into_iter().enumerate() {
        let cell = rect(i);
        for y in -4..=4 {
            for x in -4..=4 {
                let offset = (((cell.top + HEIGHT / 4 + y) * WIDTH + cell.left + WIDTH / 4 + x) * 4)
                    as usize;
                let pixel = &bgra[offset..offset + 4];
                if pixel[3] < 250
                    || pixel[0].abs_diff(b) > 12
                    || pixel[1].abs_diff(g) > 12
                    || pixel[2].abs_diff(r) > 12
                {
                    return Ok(false);
                }
            }
        }
    }
    Ok(true)
}

// The PNG lane is stricter than the sampled comparison: reject any
// mismatched pixel, including transparent alpha, before allowing encoding.
// Only permute B and R on real bytes; never synthesize or fix a frame.
pub(super) fn checked_rgba(bgra: &mut [u8]) -> Result<()> {
    check_pixels(bgra, Pattern::Original)?;
    for pixel in bgra.chunks_exact_mut(4) {
        pixel.swap(0, 2);
    }
    Ok(())
}

pub(super) fn check_pixels(bgra: &[u8], pattern: Pattern) -> Result<()> {
    if bgra.len() != FRAME_BYTES {
        return Err(Failure::Bounds);
    }
    for (i, pixel) in bgra.chunks_exact(4).enumerate() {
        let x = i % WIDTH as usize;
        let y = i / WIDTH as usize;
        let [r, g, b] = pattern.color(usize::from(y >= 90) * 2 + usize::from(x >= 160));
        if *pixel != [b, g, r, 255] {
            return Err(Failure::PixelMismatch);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognize_color_layout_not_just_byte_count_or_variance() {
        let mut bytes = vec![0; FRAME_BYTES];
        assert_eq!(verify(&bytes[..FRAME_BYTES - 1]), Err(Failure::Bounds));
        assert_eq!(verify(&bytes), Ok(false));
        for (i, p) in bytes.chunks_exact_mut(4).enumerate() {
            let x = i % 320;
            let y = i / 320;
            let [r, g, b] = RGB[usize::from(y >= 90) * 2 + usize::from(x >= 160)];
            p.copy_from_slice(&[b, g, r, 255]);
        }
        assert_eq!(verify(&bytes), Ok(true));
        #[cfg(feature = "owned-lifecycle")]
        {
            assert_eq!(
                check_pixels(&bytes, Pattern::Mirrored),
                Err(Failure::PixelMismatch)
            );
            let mut mirror = bytes.clone();
            for row in mirror.chunks_exact_mut(320 * 4) {
                row.rotate_left(160 * 4);
            }
            assert_eq!(check_pixels(&mirror, Pattern::Mirrored), Ok(()));
            let covered = (18 * 320 + 24) * 4;
            mirror[covered..covered + 4].copy_from_slice(&[60, 54, 49, 255]);
            assert_eq!(
                check_pixels(&mirror, Pattern::Mirrored),
                Err(Failure::PixelMismatch)
            );
        }
        let mut copy = bytes.clone();
        assert_eq!(checked_rgba(&mut copy), Ok(()));
        assert_eq!(&copy[..4], &[44, 72, 98, 255]);
        for offset in [0, 3, FRAME_BYTES - 2] {
            let mut altered = bytes.clone();
            altered[offset] ^= 1;
            assert_eq!(verify(&altered), Ok(true));
            assert_eq!(checked_rgba(&mut altered), Err(Failure::PixelMismatch));
        }
        let center = (45 * 320 + 80) * 4;
        bytes[center + 3] = 0;
        assert_eq!(verify(&bytes), Ok(false));
        bytes[center + 3] = 255;
        bytes.swap(center, center + 2);
        assert_eq!(verify(&bytes), Ok(false));
    }
}
