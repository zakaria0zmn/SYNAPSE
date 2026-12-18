//! Single bounded WGC readback. No picker, monitor, files or fallback.
use super::{owned::Target, *};
use std::{sync::Arc, thread};
use windows::{
    Foundation::TypedEventHandler,
    Graphics::{
        Capture::{
            Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem,
            GraphicsCaptureSession,
        },
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
        Imaging::{BitmapPixelFormat, SoftwareBitmap},
    },
    Storage::Streams::{Buffer, DataReader},
    Win32::{
        Foundation::HMODULE,
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE_HARDWARE,
            Direct3D11::{D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION, D3D11CreateDevice},
            Dxgi::{IDXGIAdapter, IDXGIDevice},
        },
        System::WinRT::{
            Direct3D11::CreateDirect3D11DeviceFromDXGIDevice,
            Graphics::Capture::IGraphicsCaptureItemInterop,
        },
    },
    core::{IInspectable, Interface, factory},
};
use windows_future::AsyncStatus;

fn diagnostic(stage: &'static str) -> impl FnOnce(windows::core::Error) -> Failure {
    move |error| Failure::Wgc(stage, error.code().0)
}

const FORMAT: DirectXPixelFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;

fn device() -> Result<IDirect3DDevice> {
    let mut device = None;
    unsafe {
        D3D11CreateDevice(
            None::<&IDXGIAdapter>,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            None,
        )
        .map_err(diagnostic("d3d"))?;
        let dxgi: IDXGIDevice = device
            .ok_or(Failure::Unavailable)?
            .cast()
            .map_err(diagnostic("dxgi"))?;
        Ok(CreateDirect3D11DeviceFromDXGIDevice(&dxgi)
            .map_err(diagnostic("d3d"))?
            .cast()?)
    }
}

// Always close inner objects before the outer pool/device. Withhold evidence if
// cleanup fails, even if a usable frame was already obtained.
fn finish<T>(result: Result<T>, close: windows::core::Result<()>) -> Result<T> {
    close.map_err(|_| Failure::Cleanup)?;
    result
}

fn pixels(bitmap: &SoftwareBitmap) -> Result<Evidence> {
    check_size(bitmap.PixelWidth()?, bitmap.PixelHeight()?)?;
    if bitmap.BitmapPixelFormat()? != BitmapPixelFormat::Bgra8 {
        return Err(Failure::Bounds);
    }
    let buffer = Buffer::Create(FRAME_BYTES as u32)?;
    bitmap.CopyToBuffer(&buffer).map_err(diagnostic("copy"))?;
    if buffer.Length()? as usize != FRAME_BYTES {
        return Err(Failure::Bounds);
    }
    let reader = DataReader::FromBuffer(&buffer)?;
    let mut bgra = vec![0; FRAME_BYTES].into_boxed_slice();
    finish(
        reader.ReadBytes(&mut bgra).map_err(diagnostic("copy")),
        reader.Close(),
    )?;
    Ok(Evidence::Frame {
        width: WIDTH as u32,
        height: HEIGHT as u32,
        bgra,
    })
}

fn readback(
    frame: &Direct3D11CaptureFrame,
    target: Target,
    admission: &Admission<'_>,
) -> Result<Evidence> {
    target.check(admission)?;
    let size = frame.ContentSize().map_err(diagnostic("frame_size"))?;
    check_size(size.Width, size.Height)?;
    let surface = frame.Surface().map_err(diagnostic("surface"))?;
    let desc = surface.Description().map_err(diagnostic("description"))?;
    check_size(desc.Width, desc.Height)?;
    if desc.Format != FORMAT {
        return Err(Failure::Bounds);
    }
    let copy =
        SoftwareBitmap::CreateCopyFromSurfaceAsync(&surface).map_err(diagnostic("readback"))?;
    while copy.Status().map_err(|_| Failure::Cleanup)? == AsyncStatus::Started {
        if let Err(reason) = target.check(admission) {
            copy.Cancel().map_err(|_| Failure::Cleanup)?;
            // A cancellation request is not completed cancellation. Quarantine
            // the process if the operation is still in flight.
            if copy.Status().map_err(|_| Failure::Cleanup)? == AsyncStatus::Started {
                return Err(Failure::Cleanup);
            }
            return finish(Err(reason), copy.Close());
        }
        thread::sleep(Duration::from_millis(4));
    }
    let bitmap = finish(
        copy.GetResults().map_err(diagnostic("readback")),
        copy.Close(),
    )?;
    let result = target.check(admission).and_then(|_| pixels(&bitmap));
    finish(result, bitmap.Close())
}

// A resize or close may prevent FrameArrived entirely. Recheck the owned
// target on each pending poll and again after observing the ready signal.
fn wait_for_frame(ready: &AtomicBool, mut check: impl FnMut() -> Result<()>) -> Result<()> {
    while !ready.load(Ordering::Acquire) {
        check()?;
        thread::sleep(Duration::from_millis(4));
    }
    check()
}

fn first_frame(
    pool: &Direct3D11CaptureFramePool,
    item: &GraphicsCaptureItem,
    target: Target,
    admission: &Admission<'_>,
    before_release: impl FnOnce(&Evidence) -> Result<()>,
) -> Result<Evidence> {
    let session = pool
        .CreateCaptureSession(item)
        .map_err(diagnostic("create_session"))?;
    let result = (|| {
        // Retain the OS border policy; never suppress indicators or request access.
        session
            .SetIsCursorCaptureEnabled(false)
            .map_err(diagnostic("cursor"))?;
        session
            .SetIncludeSecondaryWindows(false)
            .map_err(diagnostic("secondary"))?;
        if session
            .IsCursorCaptureEnabled()
            .map_err(diagnostic("cursor"))?
            || session
                .IncludeSecondaryWindows()
                .map_err(diagnostic("secondary"))?
        {
            return Err(Failure::Unavailable);
        }
        let ready = Arc::new(AtomicBool::new(false));
        let signal = ready.clone();
        let handler =
            TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(move |_, _| {
                signal.store(true, Ordering::Release);
                Ok(())
            });
        let token = pool
            .FrameArrived(&handler)
            .map_err(diagnostic("subscribe"))?;
        let result = (|| {
            target.check(admission)?;
            session.StartCapture().map_err(diagnostic("start"))?;
            wait_for_frame(&ready, || target.check(admission).map(|_| ()))?;
            let frame = pool.TryGetNextFrame().map_err(diagnostic("frame"))?;
            // Never publish a copied frame after a resize or lost identity.
            // The diagnostic interlock holds only a verified synthetic frame
            // here, with the WGC session still open, for a controlled change.
            let result = readback(&frame, target, admission).and_then(|evidence| {
                before_release(&evidence)?;
                target.check(admission)?;
                Ok(evidence)
            });
            finish(result, frame.Close())
        })();
        finish(result, pool.RemoveFrameArrived(token))
    })();
    finish(result, session.Close())
}

pub(super) fn capture(target: Target, admission: &Admission<'_>) -> Result<Evidence> {
    capture_checked(target, admission, |_| Ok(()))
}

pub(super) fn capture_checked(
    target: Target,
    admission: &Admission<'_>,
    before_release: impl FnOnce(&Evidence) -> Result<()>,
) -> Result<Evidence> {
    if !GraphicsCaptureSession::IsSupported().map_err(diagnostic("support"))? {
        return Err(Failure::Unavailable);
    }
    let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
        .map_err(diagnostic("factory"))?;
    let hwnd = target.check(admission)?;
    let item: GraphicsCaptureItem =
        unsafe { interop.CreateForWindow(hwnd) }.map_err(diagnostic("create_item"))?;
    let size = item.Size().map_err(diagnostic("item_size"))?;
    check_size(size.Width, size.Height)?;
    target.check(admission)?;
    let device = device()?;
    let result = (|| {
        target.check(admission)?;
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&device, FORMAT, 1, size)
            .map_err(diagnostic("create_pool"))?;
        finish(
            first_frame(&pool, &item, target, admission, before_release),
            pool.Close(),
        )
    })();
    finish(result, device.Close())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_frame_stops_on_target_loss_resize_or_expiry_without_a_signal() {
        for reason in [
            Failure::Identity,
            Failure::Bounds,
            Failure::Denied,
            Failure::Deadline,
        ] {
            let ready = AtomicBool::new(false);
            let mut polls = 0;
            let result = wait_for_frame(&ready, || {
                polls += 1;
                if polls == 1 { Ok(()) } else { Err(reason) }
            });
            assert_eq!(result, Err(reason));
            assert_eq!(polls, 2);
        }
    }

    #[test]
    fn arrival_during_a_poll_still_requires_a_final_valid_target() {
        let ready = AtomicBool::new(false);
        let result = wait_for_frame(&ready, || {
            if ready.swap(true, Ordering::AcqRel) {
                return Err(Failure::Identity);
            }
            Ok(())
        });
        assert_eq!(result, Err(Failure::Identity));
        assert_eq!(wait_for_frame(&ready, || Ok(())), Ok(()));
    }

    #[test]
    fn cleanup_refusal_suppresses_results() {
        assert_eq!(
            finish(Ok(7), Err(windows::core::Error::empty())),
            Err(Failure::Cleanup)
        );
        assert_eq!(
            finish(Err::<u8, _>(Failure::Denied), Ok(())),
            Err(Failure::Denied)
        );
    }
}
