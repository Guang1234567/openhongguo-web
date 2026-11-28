<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { api, type SeriesSummary } from '@/api/client'
import { libraryStore } from '@/stores/history'
import DramaCard from '@/components/DramaCard.vue'
import CoverImage from '@/components/CoverImage.vue'
import { Play, ChevronRight, RefreshCw } from 'lucide-vue-next'

defineOptions({ name: 'HomeView' })

const channels = ['推荐', '真人剧', '漫剧', '电影', '找剧', '经典']
const BATCH_SIZE = 12
const activeChannel = ref('推荐')
const items = ref<SeriesSummary[]>([])
const cursor = ref('')
const hasMore = ref(false)
const loading = ref(false)
const swapping = ref(false)
const loadingMore = ref(false)
const error = ref('')

interface ChannelState {
  items: SeriesSummary[]
  cursor: string
  hasMore: boolean
  seenIds: Set<string>
  buffer: SeriesSummary[]
  allPool: SeriesSummary[]
  prefetchPromise: Promise<void> | null
}

const channelCache = new Map<string, ChannelState>()
let viewGen = 0

function getOrCreateState(ch: string): ChannelState {
  let st = channelCache.get(ch)
  if (!st) {
    st = {
      items: [],
      cursor: '',
      hasMore: false,
      seenIds: new Set(),
      buffer: [],
      allPool: [],
      prefetchPromise: null,
    }
    channelCache.set(ch, st)
  }
  return st
}

function syncViewFromState(ch: string, st: ChannelState) {
  if (activeChannel.value !== ch) return
  items.value = [...st.items]
  cursor.value = st.cursor
  hasMore.value = Boolean((st.hasMore && st.cursor) || st.buffer.length > 0)
}

function addUniqueToPool(st: ChannelState, list: SeriesSummary[]) {
  const poolIds = new Set(st.allPool.map((x) => x.id))
  for (const it of list) {
    if (!poolIds.has(it.id)) {
      poolIds.add(it.id)
      st.allPool.push(it)
    }
  }
}

function pushFreshToBuffer(st: ChannelState, incoming: SeriesSummary[]) {
  const bufIds = new Set(st.buffer.map((x) => x.id))
  for (const it of incoming) {
    if (!st.seenIds.has(it.id) && !bufIds.has(it.id)) {
      bufIds.add(it.id)
      st.buffer.push(it)
    }
  }
}

/**
 * Silently prefetches the next batch along the channel cursor so clicking "换一批"
 * or "加载更多" swaps instantly (<10ms) with genuinely new items.
 */
function ensureBuffer(ch: string, minCount = BATCH_SIZE): Promise<void> {
  const st = getOrCreateState(ch)
  if (st.buffer.length >= minCount || !st.hasMore || !st.cursor) {
    return Promise.resolve()
  }
  if (st.prefetchPromise) {
    return st.prefetchPromise
  }

  const run = (async () => {
    // At most 2 lightweight cursor hops per background refill to keep buffer stocked with >= 12 fresh items
    let hops = 0
    while (st.buffer.length < minCount && st.hasMore && st.cursor && hops < 2) {
      hops++
      try {
        const nextPage = await api.discover(ch, st.cursor, false)
        const incoming = nextPage.items || []
        addUniqueToPool(st, incoming)
        pushFreshToBuffer(st, incoming)
        st.cursor = nextPage.cursor || ''
        st.hasMore = Boolean(nextPage.has_more && nextPage.cursor)
        // If current screen still has fewer than BATCH_SIZE items (e.g. fast first paint), top it up smoothly
        if (st.items.length < BATCH_SIZE && st.buffer.length > 0) {
          const need = BATCH_SIZE - st.items.length
          const extra = st.buffer.splice(0, need)
          for (const it of extra) st.seenIds.add(it.id)
          st.items.push(...extra)
          syncViewFromState(ch, st)
        }
        if (incoming.length === 0) break
      } catch {
        break
      }
    }
    syncViewFromState(ch, st)
  })()

  st.prefetchPromise = run.finally(() => {
    if (st.prefetchPromise === run) {
      st.prefetchPromise = null
    }
  })
  return st.prefetchPromise
}

async function selectChannel(ch: string, forceReload = false) {
  const gen = ++viewGen
  activeChannel.value = ch
  error.value = ''

  const st = getOrCreateState(ch)
  if (!forceReload && st.items.length > 0) {
    loading.value = false
    syncViewFromState(ch, st)
    void ensureBuffer(ch)
    return
  }

  loading.value = true
  items.value = []
  cursor.value = ''
  hasMore.value = false

  try {
    const page = await api.discover(ch, '', forceReload)
    if (gen !== viewGen) return

    const incoming = page.items || []
    st.seenIds.clear()
    st.buffer = []
    st.allPool = []
    addUniqueToPool(st, incoming)

    // For large single-page responses (e.g. 电影 35 items, 经典 32 items), show a crisp first batch
    // and stash the remainder in buffer so "换一批" swaps instantaneously with zero extra requests.
    const initialTake = incoming.length > 18 ? 18 : incoming.length
    st.items = incoming.slice(0, initialTake)
    for (const it of st.items) st.seenIds.add(it.id)
    pushFreshToBuffer(st, incoming.slice(initialTake))

    st.cursor = page.cursor || ''
    st.hasMore = Boolean(page.has_more && page.cursor)

    syncViewFromState(ch, st)
    void ensureBuffer(ch)
  } catch (e: any) {
    if (gen !== viewGen) return
    error.value = e?.message || '加载失败，请稍后重试'
  } finally {
    if (gen === viewGen) {
      loading.value = false
    }
  }
}

/**
 * True "换一批": advances along cursor/buffer to always show fresh unseen items
 * instead of resetting to offset=0 (which previously took ~10s and repeated old cards).
 */
async function swapBatch() {
  const ch = activeChannel.value
  const st = getOrCreateState(ch)
  if (loading.value || swapping.value) return
  swapping.value = true
  error.value = ''

  try {
    const batchSize = st.items.length >= 18 ? 18 : BATCH_SIZE

    // 1. If buffer is empty, wait for in-flight prefetch or fetch 1 cursor page (~1-2s)
    if (st.buffer.length === 0) {
      if (st.prefetchPromise) {
        await st.prefetchPromise
      } else if (st.hasMore && st.cursor) {
        await ensureBuffer(ch, batchSize)
      }
    }

    // 2. Instant swap from preloaded fresh buffer
    if (st.buffer.length > 0) {
      const nextBatch = st.buffer.splice(0, batchSize)
      for (const it of nextBatch) st.seenIds.add(it.id)
      st.items = nextBatch
      syncViewFromState(ch, st)
      // Silently refill next batch in background
      void ensureBuffer(ch, batchSize)
      return
    }

    // 3. Channel reached the end (e.g. finite tab like 经典): rotate/shuffle cached pool or reload fresh
    const currentIds = new Set(st.items.map((x) => x.id))
    const rotated = st.allPool.filter((x) => !currentIds.has(x.id))
    if (rotated.length > 0) {
      st.seenIds.clear()
      // Shuffle so each wrap-around feels fresh
      const shuffled = [...rotated]
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
      }
      const nextBatch = shuffled.slice(0, batchSize)
      st.items = nextBatch
      for (const it of nextBatch) st.seenIds.add(it.id)
      pushFreshToBuffer(st, shuffled.slice(batchSize))
      syncViewFromState(ch, st)
      return
    }

    // Fallback: fresh reload from upstream
    await selectChannel(ch, true)
  } finally {
    swapping.value = false
  }
}

async function loadMore() {
  const ch = activeChannel.value
  const st = getOrCreateState(ch)
  if (loadingMore.value || loading.value) return
  loadingMore.value = true
  try {
    if (st.buffer.length === 0) {
      await ensureBuffer(ch, BATCH_SIZE)
    }
    if (st.buffer.length > 0) {
      const extra = st.buffer.splice(0, BATCH_SIZE)
      for (const it of extra) st.seenIds.add(it.id)
      st.items.push(...extra)
      syncViewFromState(ch, st)
      void ensureBuffer(ch, BATCH_SIZE)
    }
  } catch (e: any) {
    error.value = e?.message || '加载失败，请稍后重试'
  } finally {
    loadingMore.value = false
  }
}

onMounted(() => {
  void selectChannel(activeChannel.value, false)
})
</script>

<template>
  <div class="container page">
    <section v-if="libraryStore.history.length" class="continue-section">
      <div class="section-head">
        <h2 class="section-title">继续观看</h2>
        <RouterLink to="/library" class="more-link">
          全部记录
          <ChevronRight :size="15" />
        </RouterLink>
      </div>
      <div class="continue-row">
        <RouterLink
          v-for="rec in libraryStore.history.slice(0, 6)"
          :key="rec.seriesId"
          :to="`/watch/${rec.seriesId}?ep=${rec.episodeNumber}`"
          class="continue-card"
        >
          <div class="continue-thumb">
            <CoverImage v-if="rec.coverUrl" :src="rec.coverUrl" :alt="rec.title" />
            <span class="mini-play"><Play :size="12" fill="currentColor" /></span>
          </div>
          <div class="continue-info">
            <div class="continue-title">{{ rec.title }}</div>
            <div class="continue-meta">
              看到第 {{ rec.episodeNumber }} 集<template v-if="rec.totalEpisodes"> / 共 {{ rec.totalEpisodes }} 集</template>
            </div>
          </div>
        </RouterLink>
      </div>
    </section>

    <div class="toolbar">
      <div class="h-scroll channel-strip">
        <button
          v-for="ch in channels"
          :key="ch"
          class="chip"
          :class="{ active: activeChannel === ch }"
          @click="selectChannel(ch, false)"
        >
          {{ ch }}
        </button>
      </div>
      <button class="btn btn-sm refresh-btn" :disabled="loading || swapping" @click="swapBatch">
        <RefreshCw :size="13" :class="{ spinning: swapping }" />
        {{ swapping ? '切换中…' : '换一批' }}
      </button>
    </div>

    <div v-if="loading" class="skeleton-grid">
      <div v-for="n in 12" :key="n" class="skeleton-card">
        <div class="skeleton-poster" />
        <div class="skeleton-line" />
      </div>
    </div>

    <div v-else-if="error && !items.length" class="state-box">
      <p>{{ error }}</p>
      <button class="btn btn-primary" @click="selectChannel(activeChannel, true)">重新加载</button>
    </div>

    <template v-else>
      <div class="drama-grid">
        <DramaCard
          v-for="item in items"
          :key="item.id"
          :id="item.id"
          :title="item.title"
          :cover-url="item.cover_url"
          :episode-count="item.episode_count"
          :subtitle="item.category || item.description"
        />
      </div>

      <div v-if="hasMore" class="load-more-wrap">
        <button class="btn" :disabled="loadingMore" @click="loadMore">
          {{ loadingMore ? '正在加载更多…' : '加载更多' }}
        </button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.continue-section {
  margin-bottom: 24px;
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}

.section-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.more-link {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  font-size: 13px;
  color: var(--text-secondary);
}

.more-link:hover {
  color: var(--text);
}

.continue-row {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 10px;
}

.continue-card {
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 8px;
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  transition: background-color 0.15s, border-color 0.15s;
}

.continue-card:hover {
  background: var(--bg-surface);
  border-color: var(--border-strong);
}

.continue-thumb {
  position: relative;
  width: 44px;
  height: 58px;
  border-radius: 6px;
  overflow: hidden;
  background: var(--bg-surface);
  flex-shrink: 0;
}

.continue-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.mini-play {
  position: absolute;
  right: 3px;
  bottom: 3px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: rgba(229, 72, 77, 0.9);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  padding-left: 1px;
}

.continue-info {
  min-width: 0;
  flex: 1;
}

.continue-title {
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.continue-meta {
  margin-top: 3px;
  font-size: 12px;
  color: var(--text-muted);
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 18px;
}

.channel-strip {
  flex: 1;
  min-width: 0;
}

.refresh-btn {
  flex-shrink: 0;
  height: 32px;
}

.spinning {
  animation: ohg-spin 0.8s linear infinite;
}

@keyframes ohg-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
