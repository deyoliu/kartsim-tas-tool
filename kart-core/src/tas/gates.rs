//! tools/tas-gates.mjs: route gates crossed between telemetry rows. The game's route can move more than one section
//! in one update (it looks one gate past the next), so a change from section a to b crossed the outgoing gate of every
//! section on the route walk a -> ... -> b (b excluded); a move backwards crossed none.

/// Sections whose outgoing gate a move from section `a` to section `b` crossed, in route order.
pub fn gates_crossed(next: &[Vec<usize>], a: usize, b: usize) -> Vec<usize> {
    fn walk(next: &[Vec<usize>], s: usize, b: usize, left: usize) -> Option<Vec<usize>> {
        if s == b { return Some(Vec::new()); }
        if left == 0 { return None; }
        for &n in &next[s] {
            if let Some(mut rest) = walk(next, n, b, left - 1) { rest.insert(0, s); return Some(rest); }
        }
        None
    }
    if next.get(a).is_none() { return vec![a]; }
    walk(next, a, b, 3).unwrap_or_default()
}

/// Frames f (the state after f frames) at which the kart crossed the outgoing gate of section `gate`, from a section column.
pub fn gate_crossings(section: &[u16], gate: usize, next: &[Vec<usize>], up_to: usize) -> Vec<usize> {
    (1..=up_to).filter(|&f| section[f] != section[f - 1] && gates_crossed(next, section[f - 1] as usize, section[f] as usize).contains(&gate)).collect()
}
