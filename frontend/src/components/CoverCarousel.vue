<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { attachmentUrl } from '../api'
import AppIcon from './AppIcon.vue'

/**
 * 箱子封面的多图轮播：横向 scroll-snap 滑动 + 右上角 1/3 计数徽标 + 底部圆点 + 右侧露边。
 * 只有一张照片时不显示徽标/圆点；没有照片时显示 box 图标占位。
 * 根元素是 <span>（display:block）：卡片里它嵌在 <button class="container-open"> 内，
 * 不能用 div 也不能嵌套 button。
 */
const props = withDefaults(defineProps<{
  ids?: number[]
  alt?: string
  /** true 时点击某张图会 emit open(index)，由详情弹窗打开灯箱预览；卡片里保持 false 让点击冒泡去开箱子 */
  interactive?: boolean
}>(), { ids: () => [], alt: '', interactive: false })

const emit = defineEmits<{ open: [index: number] }>()

const scroller = ref<HTMLElement | null>(null)
const index = ref(0)
const urls = computed(() => (props.ids ?? []).map((id) => attachmentUrl(id)).filter(Boolean))
const count = computed(() => urls.value.length)
// 附件列表刷新（删掉一张）后下标可能越界，夹回合法范围
const current = computed(() => Math.min(index.value, Math.max(0, count.value - 1)))

function onScroll(): void {
  const el = scroller.value
  if (!el || count.value < 2) { index.value = 0; return }
  const slides = Array.from(el.children) as HTMLElement[]
  let best = 0
  let bestDist = Infinity
  slides.forEach((slide, i) => {
    const dist = Math.abs(slide.offsetLeft - el.scrollLeft)
    if (dist < bestDist) { bestDist = dist; best = i }
  })
  index.value = best
}

function onSlideClick(i: number, event: MouseEvent): void {
  if (!props.interactive) return // 冒泡给外层卡片按钮 → 打开箱子详情
  event.stopPropagation()
  emit('open', i)
}

// 只监听首帧用，避免某些内核不派发初始 scroll 事件
onMounted(() => { index.value = 0 })
onBeforeUnmount(() => { index.value = 0 })
</script>

<template>
  <span class="cover-carousel" :class="{ multi: count > 1, empty: !count }">
    <span v-if="count" ref="scroller" class="cover-strip" @scroll.passive="onScroll">
      <span
        v-for="(url, i) in urls"
        :key="i"
        class="cover-slide"
        @click="onSlideClick(i, $event)"
      >
        <img :src="url" :alt="alt" loading="lazy" draggable="false" />
      </span>
    </span>
    <span v-else class="cover-empty"><slot><AppIcon name="box" :size="30" /></slot></span>
    <span v-if="count > 1" class="cover-count" aria-hidden="true">{{ current + 1 }}/{{ count }}</span>
    <span v-if="count > 1" class="cover-dots" aria-hidden="true">
      <i v-for="(_, i) in urls" :key="i" :class="{ on: i === current }"></i>
    </span>
  </span>
</template>
