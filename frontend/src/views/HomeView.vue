<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { api, type SeriesSummary } from '@/api/client'
import { libraryStore } from '@/stores/history'
import DramaCard from '@/components/DramaCard.vue'
import CoverImage from '@/components/CoverImage.vue'
import { Play, ChevronRight, RefreshCw } from 'lucide-vue-next'

defineOptions({ name: 'HomeView' })

const channels = ['推荐', '真人剧', '漫剧', '电影', '找剧', '经典']
const activeChannel = ref('推荐')
const items = ref<SeriesSummary[]>([])
const cursor = ref('')
const hasMore = ref(false)
const loading = ref(false)
const loadingMore = ref(false)
const error = ref('')

async function loadChannel(ch: string, reset = true, forceRefresh = false) {
  activeChannel.value = ch
  if (reset) {
    loading.value = true
    error.value = ''
    items.value = []
    cursor.value = ''
  } else {
    loadingMore.value = true
  }

  try {
    const page = await api.discover(ch, reset ? '' : cursor.value, forceRefresh)
    const incoming = page.items || []
    if (reset) {
      items.value = incoming
    } else {
      const seen = new Set(items.value.map((i) => i.id))
      items.value.push(...incoming.filter((i) => !seen.has(i.id)))
    }
    cursor.value = page.cursor || ''
    hasMore.value = Boolean(page.has_more && page.cursor)
  } catch (e: any) {
    error.value = e?.message || '加载失败，请稍后重试'
  } finally {
    loading.value = false
    loadingMore.value = false
  }
}

onMounted(() => {
  loadChannel(activeChannel.value, true)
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
          @click="loadChannel(ch, true)"
        >
          {{ ch }}
        </button>
      </div>
      <button class="btn btn-sm refresh-btn" :disabled="loading" @click="loadChannel(activeChannel, true, true)">
        <RefreshCw :size="13" />
        换一批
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
      <button class="btn btn-primary" @click="loadChannel(activeChannel, true)">重新加载</button>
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
        <button class="btn" :disabled="loadingMore" @click="loadChannel(activeChannel, false)">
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
</style>
