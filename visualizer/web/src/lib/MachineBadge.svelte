<script>
  import { Monitor } from 'lucide-svelte'

  // No machine name means this machine. Neutral tones only: colour is left for status.
  let { machine = null } = $props()
</script>

<span class="machine" class:remote={machine}><Monitor size={12} aria-hidden="true" />{machine ?? 'This machine'}</span>

<style>
  .machine { display:inline-flex; align-items:center; gap:.3rem; padding:.1rem .4rem; border:1px solid var(--neutral); border-radius:var(--radius-sm); color:var(--neutral); font-size:.71rem; font-weight:600; white-space:nowrap; }
  .machine.remote { background:var(--neutral); color:var(--panel); }
</style>
