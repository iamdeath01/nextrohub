//! Windows process-loopback audio. Capturing the shared desktop mix would
//! expose the owner's other applications, so there is deliberately no fallback.
use anyhow::{bail, Result};
use std::collections::VecDeque;
use std::io::Write;
use std::process::ChildStdin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::{self, JoinHandle};
use std::time::Duration;
use wasapi::{initialize_mta, AudioClient, Direction, SampleType, StreamMode, WaveFormat};

pub struct AudioCapture {
    stopped: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl AudioCapture {
    pub fn start(pid: u32, output: ChildStdin) -> Result<Self> {
        let stopped = Arc::new(AtomicBool::new(false));
        let flag = stopped.clone();
        let (ready_tx, ready_rx) = mpsc::sync_channel(1);
        let handle = thread::Builder::new()
            .name("p2play-game-audio".into())
            .spawn(move || {
                if let Err(error) = run_capture(pid, output, flag, ready_tx) {
                    eprintln!("Game audio stopped: {error:#}");
                }
            })?;
        match ready_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(())) => Ok(Self {
                stopped,
                handle: Some(handle),
            }),
            Ok(Err(error)) => {
                stopped.store(true, Ordering::SeqCst);
                let _ = handle.join();
                bail!("Per-process audio capture unavailable: {error}")
            }
            Err(_) => {
                stopped.store(true, Ordering::SeqCst);
                bail!("Per-process audio capture did not start")
            }
        }
    }

    pub fn stop(&mut self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for AudioCapture {
    fn drop(&mut self) {
        self.stop();
    }
}

fn run_capture(
    pid: u32,
    mut output: ChildStdin,
    stopped: Arc<AtomicBool>,
    ready: mpsc::SyncSender<Result<(), String>>,
) -> Result<()> {
    let initialized = initialize_mta();
    if !initialized.is_ok() {
        let _ = ready.send(Err(format!("COM initialization: {initialized}")));
        bail!("COM initialization: {initialized}");
    }
    let format = WaveFormat::new(32, 32, &SampleType::Float, 48_000, 2, None);
    let mut client = match AudioClient::new_application_loopback_client(pid, true) {
        Ok(client) => client,
        Err(error) => {
            let _ = ready.send(Err(error.to_string()));
            return Err(error.into());
        }
    };
    let mode = StreamMode::EventsShared {
        autoconvert: true,
        buffer_duration_hns: 0,
    };
    if let Err(error) = client.initialize_client(&format, &Direction::Capture, &mode) {
        let _ = ready.send(Err(error.to_string()));
        return Err(error.into());
    }
    let event = client.set_get_eventhandle()?;
    let capture = client.get_audiocaptureclient()?;
    client.start_stream()?;
    let _ = ready.send(Ok(()));

    let chunk_bytes = 960 * format.get_blockalign() as usize; // 20 ms at 48 kHz
    let mut queue = VecDeque::with_capacity(chunk_bytes * 4);
    while !stopped.load(Ordering::SeqCst) {
        let frames = capture.get_next_packet_size()?.unwrap_or(0);
        if frames > 0 {
            capture.read_from_device_to_deque(&mut queue)?;
        }
        while queue.len() >= chunk_bytes {
            let mut chunk = vec![0; chunk_bytes];
            for byte in &mut chunk {
                *byte = queue.pop_front().unwrap();
            }
            output.write_all(&chunk)?;
        }
        let _ = event.wait_for_event(100);
    }
    client.stop_stream()?;
    Ok(())
}
