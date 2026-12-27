//! Gemeinsamer Speicher für Anfragen und Antworten, die der Server gerade hält: insgesamt und je Client begrenzt.
//! Ein einzelner Client kann ihn damit nicht für alle belegen. Belegt wird vor dem Lesen, frei wird der Platz erst,
//! wenn der Inhalt wirklich weg ist ([`Permit`] liegt beim Inhalt).

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// Einheit, in der Speicher vergeben wird.
const UNIT: usize = 64 << 10;
/// So lange wartet eine Anfrage auf freien Platz.
const WAIT: Duration = Duration::from_secs(20);

fn units(bytes: usize) -> u32 {
    u32::try_from(bytes.div_ceil(UNIT).max(1)).unwrap_or(u32::MAX)
}

/// Belegter Platz; beim Verwerfen wieder frei.
#[derive(Debug)]
pub struct Permit {
    client: OwnedSemaphorePermit,
    total: OwnedSemaphorePermit,
}

impl Permit {
    /// Auf `bytes` verkleinern (ohne Längenangabe war der Höchstwert belegt).
    pub fn shrink(&mut self, bytes: usize) {
        for p in [&mut self.client, &mut self.total] {
            let rest = p.num_permits().saturating_sub(units(bytes) as usize);
            drop(p.split(rest));
        }
    }
}

#[derive(Debug)]
pub struct Budget {
    total: Arc<Semaphore>,
    per_client: usize,
    clients: Mutex<HashMap<IpAddr, Arc<Semaphore>>>,
}

impl Budget {
    pub fn new(total_bytes: usize, client_bytes: usize) -> Budget {
        Budget {
            total: Arc::new(Semaphore::new(total_bytes / UNIT)),
            per_client: client_bytes / UNIT,
            clients: Mutex::default(),
        }
    }

    /// Platz für `bytes`; `None`, wenn auch nach [`WAIT`] keiner frei ist. Wer an der Grenze seines Clients wartet,
    /// belegt nichts vom gemeinsamen Platz.
    pub async fn acquire(&self, client: IpAddr, bytes: usize) -> Option<Permit> {
        let own = {
            let mut clients = self.clients.lock().unwrap_or_else(PoisonError::into_inner);
            Arc::clone(clients.entry(client).or_insert_with(|| Arc::new(Semaphore::new(self.per_client))))
        };
        tokio::time::timeout(WAIT, async {
            let client = own.acquire_many_owned(units(bytes)).await.ok()?;
            let total = Arc::clone(&self.total).acquire_many_owned(units(bytes)).await.ok()?;
            Some(Permit { client, total })
        })
        .await
        .ok()
        .flatten()
    }

    /// Clients ohne belegten Platz vergessen.
    pub fn sweep(&self) {
        self.clients.lock().unwrap_or_else(PoisonError::into_inner).retain(|_, s| Arc::strong_count(s) > 1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: IpAddr = IpAddr::V4(std::net::Ipv4Addr::new(192, 0, 2, 1));
    const B: IpAddr = IpAddr::V4(std::net::Ipv4Addr::new(192, 0, 2, 2));

    #[tokio::test(start_paused = true)]
    async fn one_client_cannot_use_up_the_memory_of_all() {
        let budget = Budget::new(8 * UNIT, 4 * UNIT);
        let mut held = budget.acquire(A, 4 * UNIT).await.expect("frei");
        assert!(budget.acquire(A, 1).await.is_none(), "eigene Grenze erreicht");
        assert!(budget.acquire(B, 4 * UNIT).await.is_some(), "andere sind nicht betroffen");
        held.shrink(10);
        assert!(budget.acquire(A, 3 * UNIT).await.is_some());
        budget.sweep();
        assert_eq!(budget.clients.lock().unwrap().len(), 1, "A belegt noch Platz");
        drop(held);
        budget.sweep();
        assert!(budget.clients.lock().unwrap().is_empty());
        assert_eq!(budget.total.available_permits(), 8);
    }
}
