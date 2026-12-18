//! One fixed-size authorized synthetic image, only in explicit development builds.
//! No metadata, arbitrary paths, raw output or unbounded Vec writer.
use base64::{Engine, engine::general_purpose::STANDARD};
use png::{BitDepth, ColorType, Compression, Decoder, Encoder, Filter, Limits};
use sha2::{Digest, Sha256};
use std::io::Cursor;
use synapse_owned_desktop::Failure;

const CAP: usize = 16 * 1024;
const FRAME: usize = 320 * 180 * 4;

fn compress(pixels: &[u8], output: &mut [u8]) -> Result<usize, Failure> {
    if pixels.len() != FRAME {
        return Err(Failure::Bounds);
    }
    let mut dst = Cursor::new(output);
    {
        let mut encoder = Encoder::new(&mut dst, 320, 180);
        encoder.set_color(ColorType::Rgba);
        encoder.set_depth(BitDepth::Eight);
        encoder.set_compression(Compression::Balanced);
        encoder.set_filter(Filter::NoFilter);
        let mut writer = encoder.write_header().map_err(|_| Failure::Codec)?;
        writer
            .write_image_data(pixels)
            .map_err(|_| Failure::Codec)?;
        writer.finish().map_err(|_| Failure::Codec)?;
    }
    Ok(dst.position() as usize)
}

fn verify(encoded: &[u8], pixels: &[u8]) -> Result<(), Failure> {
    if encoded.is_empty() || encoded.len() > CAP || pixels.len() != FRAME {
        return Err(Failure::Bounds);
    }
    let mut decoder = Decoder::new(Cursor::new(encoded));
    decoder.set_limits(Limits { bytes: 512 * 1024 });
    let mut reader = decoder.read_info().map_err(|_| Failure::Codec)?;
    let info = reader.info();
    if info.width != 320
        || info.height != 180
        || info.interlaced
        || info.animation_control.is_some()
        || info.color_type != ColorType::Rgba
        || info.bit_depth != BitDepth::Eight
        || reader.output_buffer_size() != Some(FRAME)
    {
        return Err(Failure::Bounds);
    }
    let mut decoded = vec![0; FRAME];
    let shape = reader
        .next_frame(&mut decoded)
        .map_err(|_| Failure::Codec)?;
    if shape.buffer_size() != FRAME || decoded != pixels {
        return Err(Failure::PixelMismatch);
    }
    reader.finish().map_err(|_| Failure::Codec)
}

// Called inside the one-use process only, after full WGC pixel comparison,
// geometry checks and confirmation that its HWND has been destroyed.
pub(super) fn encode(pixels: &[u8], dpi: u32) -> Result<String, Failure> {
    let mut output = vec![0; CAP];
    let size = compress(pixels, &mut output)?;
    let bytes = &output[..size];
    verify(bytes, pixels)?;
    let sha = format!("{:x}", Sha256::digest(bytes));
    let data = STANDARD.encode(bytes);
    Ok(format!(
        r#"{{"kind":"visible_png","width":320,"height":180,"byte_length":{size},"sha256":"{sha}","mime":"image/png","data":"{data}","dpi":{dpi},"window_destroyed":true}}"#
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_encode_validates_real_pixel_equivalence_and_corruption() {
        let colors = [
            [44, 72, 98, 255],
            [168, 115, 76, 255],
            [78, 137, 124, 255],
            [119, 82, 132, 255],
        ];
        let mut pixels = vec![0; FRAME];
        for (i, p) in pixels.chunks_exact_mut(4).enumerate() {
            p.copy_from_slice(
                &colors[usize::from(i >= 320 * 90) * 2 + usize::from(i % 320 >= 160)],
            );
        }
        let mut encoded = vec![0; CAP];
        assert!(compress(&pixels[..FRAME - 1], &mut encoded).is_err());
        assert!(compress(&pixels, &mut encoded[..64]).is_err());
        let size = compress(&pixels, &mut encoded).unwrap();
        let image = &mut encoded[..size];
        assert_eq!(verify(image, &pixels), Ok(()));
        let digest = format!("{:x}", Sha256::digest(&*image));
        // Pin the adapter contract, not merely agreement with this encoder.
        assert_eq!(size, 1252);
        assert_eq!(
            digest,
            "0d17203677033b5547bc4a67641a07b1143f2f4213afcf2fa67de53e36b6d433"
        );
        println!("synthetic codec reference only: {size} bytes; sha256={digest}");
        let reply = encode(&pixels, 96).unwrap();
        assert!(reply.len() < 24 * 1024 && reply.contains(&digest));
        assert!(verify(&image[..size - 6], &pixels).is_err());
        pixels[0] ^= 1;
        assert_eq!(verify(image, &pixels), Err(Failure::PixelMismatch));
        pixels[0] ^= 1;
        image[42] ^= 1;
        assert!(verify(image, &pixels).is_err());
    }
}
