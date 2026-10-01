use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use tokio::net::UdpSocket;
use tokio::time::Duration;
use turn::auth::{generate_auth_key, AuthHandler};
use turn::relay::relay_static::RelayAddressGeneratorStatic;
use turn::server::config::{ConnConfig, ServerConfig};
use turn::server::Server;
use turn::Error;
use util::vnet::net::Net;

#[cfg(windows)]
fn ignore_udp_connection_reset(socket: &UdpSocket) -> std::io::Result<()> {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{WSAIoctl, SIO_UDP_CONNRESET};
    let disabled: u32 = 0;
    let mut returned = 0u32;
    let result = unsafe {
        WSAIoctl(
            socket.as_raw_socket() as usize,
            SIO_UDP_CONNRESET,
            &disabled as *const u32 as *const _,
            std::mem::size_of::<u32>() as u32,
            std::ptr::null_mut(),
            0,
            &mut returned,
            std::ptr::null_mut(),
            None,
        )
    };
    if result == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

struct LocalAuth {
    keys: HashMap<String, Vec<u8>>,
}

impl AuthHandler for LocalAuth {
    fn auth_handle(&self, username: &str, _realm: &str, _source: SocketAddr) -> Result<Vec<u8>, Error> {
        self.keys.get(username).cloned().ok_or(Error::ErrFakeErr)
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    env_logger::init();
    let username = std::env::var("P2PLAY_LOCAL_TURN_USER").unwrap_or_else(|_| "demo".into());
    let password = std::env::var("P2PLAY_LOCAL_TURN_PASSWORD")
        .expect("P2PLAY_LOCAL_TURN_PASSWORD is required");
    let realm = "p2play-local";
    let mut keys = HashMap::new();
    keys.insert(username.clone(), generate_auth_key(&username, realm, &password));

    let loopback = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let conn = Arc::new(UdpSocket::bind("127.0.0.1:3478").await?);
    #[cfg(windows)]
    ignore_udp_connection_reset(&conn)?;
    let server = Server::new(ServerConfig {
        conn_configs: vec![ConnConfig {
            conn,
            relay_addr_generator: Box::new(RelayAddressGeneratorStatic {
                relay_address: loopback,
                address: "127.0.0.1".into(),
                net: Arc::new(Net::new(None)),
            }),
        }],
        realm: realm.into(),
        auth_handler: Arc::new(LocalAuth { keys }),
        channel_bind_timeout: Duration::ZERO,
        alloc_close_notify: None,
    }).await?;
    println!("P2Play test TURN relay listening on 127.0.0.1:3478");
    tokio::signal::ctrl_c().await?;
    server.close().await?;
    Ok(())
}
