import UA from '../assets/data/ua'
import { formatSeconed, filterTitle, sleep } from '../utils'
import { qualityMap } from '../assets/data/quality'
import { customAlphabet } from 'nanoid'
import alphabet from '../assets/data/alphabet'
import { VideoData, Page, DownloadUrl, Subtitle, TaskData, Audio } from '../type'
import { store, pinia } from '../store'

// 自定义uuid
const nanoid = customAlphabet(alphabet, 16)

/**
 * @params videoInfo: 当前下载的视频详情 selected：所选的分p quality：所选的清晰度
 * @returns 返回下载数据 Array
 */
const getDownloadList = async (videoInfo: VideoData, selected: number[], quality: number) => {
  const downloadList: VideoData[] = []
  for (let index = 0; index < selected.length; index++) {
    const currentPage = selected[index]
    // 请求选中清晰度视频下载地址
    const currentPageData = videoInfo.page.find(item => item.page === currentPage)
    if (!currentPageData) throw new Error('获取视频下载地址错误')
    const currentCid = currentPageData.cid
    const currentBvid = currentPageData.bvid
    // 获取下载地址
    // 判断当前数据是否有下载地址列表，有则直接用，没有再去请求
    const downloadUrl: DownloadUrl = { video: '', audio: '' }
    const videoUrl = videoInfo.video.find(item => item.id === quality && item.cid === currentCid)
    const audioUrl = getHighQualityAudio(videoInfo.audio)
    if (videoUrl && audioUrl) {
      downloadUrl.video = videoUrl.url
      downloadUrl.audio = audioUrl.url
    } else {
      const { video, audio } = await getDownloadUrl(currentCid, currentBvid, quality)
      downloadUrl.video = video
      downloadUrl.audio = audio
    }
    // 获取字幕地址
    const subtitle = await getSubtitle(currentCid, currentBvid)
    const taskId = nanoid()
    const videoData: VideoData = {
      ...videoInfo,
      id: taskId,
      title: currentPageData.title,
      url: currentPageData.url,
      quality: quality,
      duration: currentPageData.duration,
      createdTime: +new Date(),
      cid: currentCid,
      bvid: currentBvid,
      downloadUrl,
      filePathList: handleFilePathList(selected.length === 1 ? 0 : currentPage, currentPageData.title, videoInfo.up[0].name, currentBvid, taskId),
      fileDir: handleFileDir(selected.length === 1 ? 0 : currentPage, currentPageData.title, videoInfo.up[0].name, currentBvid, taskId),
      subtitle
    }
    downloadList.push(videoData)
    if (index !== selected.length - 1) {
      await sleep(1000)
    }
  }
  return downloadList
}

const addDownload = (videoList: VideoData[] | TaskData[]) => {
  const allowDownloadCount = store.settingStore(pinia).downloadingMaxSize - store.baseStore(pinia).downloadingTaskCount
  const taskList: TaskData[] = []
  if (allowDownloadCount >= 0) {
    videoList.forEach((item, index) => {
      if (index < allowDownloadCount) {
        taskList.push({
          ...item,
          status: 1,
          progress: 0
        })
      } else {
        taskList.push({
          ...item,
          status: 4,
          progress: 0
        })
      }
    })
  }
  return taskList
}

// 只保存 bfe_id 的值，避免将整个 Set-Cookie（含属性）当成下次请求的值。
const saveResponseCookies = (cookies: string[]) => {
  const bfeId = cookies?.find(cookie => cookie.startsWith('bfe_id='))?.split(';')[0].slice('bfe_id='.length)
  if (bfeId) store.settingStore(pinia).setBfeId(bfeId)
}

const getPlayerHeaders = (bvid: string) => {
  const { SESSDATA, bfeId } = store.settingStore(pinia)
  const headers: Record<string, string> = {
    'User-Agent': UA,
    referer: `https://www.bilibili.com/video/${bvid}/`
  }
  const cookies = []
  if (SESSDATA) cookies.push(`SESSDATA=${SESSDATA}`)
  if (bfeId && !/[;\s]/.test(bfeId) && !bfeId.startsWith('bfe_id=')) cookies.push(`bfe_id=${bfeId}`)
  if (cookies.length) headers.cookie = cookies.join('; ')
  return headers
}

/**
 *
 * @returns 0: 游客，未登录 1：普通用户 2：大会员
 */
const checkLogin = async (SESSDATA: string) => {
  const { body } = await window.electron.got('https://api.bilibili.com/x/web-interface/nav', {
    headers: {
      'User-Agent': `${UA}`,
      cookie: `SESSDATA=${SESSDATA}`
    },
    responseType: 'json'
  })
  if (body.data.isLogin && !body.data.vipStatus) {
    return 1
  } else if (body.data.isLogin && body.data.vipStatus) {
    return 2
  } else {
    return 0
  }
}

// 检查url合法
const checkUrl = (url: string) => {
  const mapUrl = {
    'video/av': 'BV',
    'video/BV': 'BV',
    'play/ss': 'ss',
    'play/ep': 'ep'
  }
  let flag = false
  for (const key in mapUrl) {
    if (url.includes(key)) {
      flag = true
      return mapUrl[key]
    }
  }
  if (!flag) {
    return ''
  }
}

// 检查url是否有重定向
const checkUrlRedirect = async (videoUrl: string) => {
  const params = {
    videoUrl,
    config: {
      headers: {
        'User-Agent': `${UA}`,
        cookie: `SESSDATA=${store.settingStore(pinia).SESSDATA}`
      }
    }
  }
  const { body, redirectUrls } = await window.electron.got(params.videoUrl, params.config)
  const url = redirectUrls[0] ? redirectUrls[0] : videoUrl
  return {
    body,
    url
  }
}

const parseHtml = (html: string, type: string, url: string) => {
  switch (type) {
    case 'BV':
      return parseBV(html, url)
    case 'ss':
      return parseSS(html)
    case 'ep':
      return parseEP(html, url)
    default:
      return -1
  }
}

// 两段数据可能分散在不同的脚本中，不能依赖相邻标签或脚本顺序。
const readPageJSON = (html: string, pattern: RegExp) => {
  const match = html.match(pattern)
  if (!match) return
  try {
    return JSON.parse(match[1])
  } catch {
    return undefined
  }
}

const parseBV = async (html: string, url: string): Promise<VideoData> => {
  const state = readPageJSON(html, /window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*;?\s*(?:\(function\s*\(|<\/script>)/)
  const videoData = state?.videoData
  if (!videoData?.bvid || !videoData.pages?.length) {
    throw new Error('页面中未找到视频信息，请确认链接可正常播放')
  }
  const page = parseBVPageData(videoData, url)
  // 多 P 视频的 videoData.cid 通常指向第 1 P，页面顶层的 cid 才是当前分 P。
  const selected = Number(new URL(url).searchParams.get('p'))
  const cid = state.cid || page.find(item => item.page === selected)?.cid || videoData.cid
  const play = readPageJSON(html, /window\.__playinfo__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/)?.data
  const acceptQuality = play?.dash?.video?.length && play.accept_quality?.length
    ? { accept_quality: play.accept_quality, video: play.dash.video, audio: play.dash.audio }
    : await getAcceptQuality(cid, videoData.bvid)

  return {
    id: '',
    title: videoData.title,
    url,
    bvid: videoData.bvid,
    cid,
    cover: videoData.pic,
    createdTime: -1,
    quality: -1,
    view: videoData.stat.view,
    danmaku: videoData.stat.danmaku,
    reply: videoData.stat.reply,
    duration: formatSeconed(videoData.duration),
    up: videoData.staff?.length ? videoData.staff.map((item: any) => ({ name: item.name, mid: item.mid })) : [{ name: videoData.owner.name, mid: videoData.owner.mid }],
    qualityOptions: acceptQuality.accept_quality.map((item: number) => ({ label: qualityMap[item], value: item })),
    page,
    subtitle: [],
    video: acceptQuality.video ? acceptQuality.video.map((item: any) => ({ id: item.id, cid, url: item.baseUrl })) : [],
    audio: acceptQuality.audio ? acceptQuality.audio.map((item: any) => ({ id: item.id, cid, url: item.baseUrl })) : [],
    filePathList: [],
    fileDir: '',
    size: -1,
    downloadUrl: { video: '', audio: '' }
  }
}

const parseEP = async (html: string, url: string) => {
  try {
    const videoInfo = html.match(/\<script\>window\.\_\_INITIAL\_STATE\_\_\=([\s\S]*?)\;\(function\(\)\{var s\;/)
    if (!videoInfo) throw new Error('parse ep error')
    const { h1Title, mediaInfo, epInfo, epList } = JSON.parse(videoInfo[1])
    // 获取视频下载地址
    let acceptQuality = null
    try {
      let downLoadData: any = html.match(/\<script\>window\.\_\_playinfo\_\_\=([\s\S]*?)\<\/script\>\<script\>window\.\_\_INITIAL\_STATE\_\_\=/)
      if (!downLoadData) throw new Error('parse ep error')
      downLoadData = JSON.parse(downLoadData[1])
      acceptQuality = {
        accept_quality: downLoadData.data.accept_quality,
        video: downLoadData.data.dash.video,
        audio: downLoadData.data.dash.audio
      }
    } catch (error) {
      acceptQuality = await getAcceptQuality(epInfo.cid, epInfo.bvid)
    }
    const obj: VideoData = {
      id: '',
      title: h1Title,
      url,
      bvid: epInfo.bvid,
      cid: epInfo.cid,
      cover: `http:${mediaInfo.cover}`,
      createdTime: -1,
      quality: -1,
      view: mediaInfo.stat.views,
      danmaku: mediaInfo.stat.danmakus,
      reply: mediaInfo.stat.reply,
      duration: formatSeconed(epInfo.duration / 1000),
      up: [{ name: mediaInfo.upInfo.name, mid: mediaInfo.upInfo.mid }],
      qualityOptions: acceptQuality.accept_quality.map((item: any) => ({ label: qualityMap[item], value: item })),
      page: parseEPPageData(epList),
      subtitle: [],
      video: acceptQuality.video ? acceptQuality.video.map((item: any) => ({ id: item.id, cid: epInfo.cid, url: item.baseUrl })) : [],
      audio: acceptQuality.audio ? acceptQuality.audio.map((item: any) => ({ id: item.id, cid: epInfo.cid, url: item.baseUrl })) : [],
      filePathList: [],
      fileDir: '',
      size: -1,
      downloadUrl: { video: '', audio: '' }
    }
    console.log('ep')
    console.log(obj)
    return obj
  } catch (error: any) {
    throw new Error(error)
  }
}

const parseSS = async (html: string) => {
  try {
    const videoInfo = html.match(/\<script\>window\.\_\_INITIAL\_STATE\_\_\=([\s\S]*?)\;\(function\(\)\{var s\;/)
    if (!videoInfo) throw new Error('parse ss error')
    const { mediaInfo } = JSON.parse(videoInfo[1])
    const params = {
      url: `https://www.bilibili.com/bangumi/play/ep${mediaInfo.newestEp.id}`,
      config: {
        headers: {
          'User-Agent': `${UA}`,
          cookie: `SESSDATA=${store.settingStore(pinia).SESSDATA}`
        }
      }
    }
    const { body } = await window.electron.got(params.url, params.config)
    return parseEP(body, params.url)
  } catch (error: any) {
    throw new Error(error)
  }
}

// 获取视频清晰度列表
const getAcceptQuality = async (cid: number, bvid: string) => {
  const config = {
    headers: getPlayerHeaders(bvid),
    responseType: 'json'
  }
  const { body, headers } = await window.electron.got(
    `https://api.bilibili.com/x/player/playurl?cid=${cid}&bvid=${bvid}&qn=127&type=&otype=json&fourk=1&fnver=0&fnval=80&session=68191c1dc3c75042c6f35fba895d65b0`,
    config
  )
  if (!body.data?.dash?.video?.length || !body.data.accept_quality?.length) {
    throw new Error(body.code ? `获取清晰度失败（${body.code}）：${body.message}` : '当前视频未返回可用的播放信息')
  }
  saveResponseCookies(headers['set-cookie'])
  const { accept_quality, dash: { video, audio } } = body.data
  return {
    accept_quality,
    video,
    audio
  }
}

// 获取指定清晰度视频下载地址
const getDownloadUrl = async (cid: number, bvid: string, quality: number) => {
  const config = {
    headers: getPlayerHeaders(bvid),
    responseType: 'json'
  }
  const { body: { data: { dash } }, headers: { 'set-cookie': responseCookies } } = await window.electron.got(
    `https://api.bilibili.com/x/player/playurl?cid=${cid}&bvid=${bvid}&qn=${quality}&type=&otype=json&fourk=1&fnver=0&fnval=80&session=68191c1dc3c75042c6f35fba895d65b0`,
    config
  )
  // 保存返回的cookies
  saveResponseCookies(responseCookies)
  return {
    video: dash.video.find((item: any) => item.id === quality) ? dash.video.find((item: any) => item.id === quality).baseUrl : dash.video[0].baseUrl,
    audio: getHighQualityAudio(dash.audio).baseUrl
  }
}

// 获取视频字幕
const getSubtitle = async (cid: number, bvid: string) => {
  const config = {
    headers: getPlayerHeaders(bvid),
    responseType: 'json'
  }
  const { body: { data: { subtitle } } } = await window.electron.got(`https://api.bilibili.com/x/player/v2?cid=${cid}&bvid=${bvid}`, config)
  const subtitleList: Subtitle[] = subtitle.subtitles ? subtitle.subtitles.map((item: any) => ({ title: item.lan_doc, url: item.subtitle_url })) : []
  return subtitleList
}

// 处理filePathList
const handleFilePathList = (page: number, title: string, up: string, bvid: string, id: string): string[] => {
  const downloadPath = store.settingStore().downloadPath
  const name = `${!page ? '' : `[P${page}]`}${filterTitle(`${title}-${up}-${bvid}-${id}`)}`
  const isFolder = store.settingStore().isFolder
  return [
    `${downloadPath}/${isFolder ? `${name}/` : ''}${name}.mp4`,
    `${downloadPath}/${isFolder ? `${name}/` : ''}${name}.png`,
    `${downloadPath}/${isFolder ? `${name}/` : ''}${name}-video.m4s`,
    `${downloadPath}/${isFolder ? `${name}/` : ''}${name}-audio.m4s`,
    isFolder ? `${downloadPath}/${name}/` : ''
  ]
}

// 处理fileDir
const handleFileDir = (page: number, title: string, up: string, bvid: string, id: string): string => {
  const downloadPath = store.settingStore().downloadPath
  const name = `${!page ? '' : `[P${page}]`}${filterTitle(`${title}-${up}-${bvid}-${id}`)}`
  const isFolder = store.settingStore().isFolder
  return `${downloadPath}${isFolder ? `/${name}/` : ''}`
}

// 处理bv多p逻辑
const parseBVPageData = ({ bvid, title, pages }: { bvid: string, title: string, pages: any[] }, url: string): Page[] => {
  const len = pages.length
  if (len === 1) {
    return [
      {
        title,
        url,
        page: pages[0].page,
        duration: formatSeconed(pages[0].duration),
        cid: pages[0].cid,
        bvid: bvid
      }
    ]
  } else {
    return pages.map(item => ({
      title: item.part,
      page: item.page,
      duration: formatSeconed(item.duration),
      cid: item.cid,
      bvid: bvid,
      url: `https://www.bilibili.com/video/${bvid}/?p=${item.page}`
    }))
  }
}

// 处理ep多p逻辑
const parseEPPageData = (epList: any[]): Page[] => {
  return epList.map((item, index) => ({
    title: item.share_copy,
    page: index + 1,
    duration: formatSeconed(item.duration / 1000),
    cid: item.cid,
    bvid: item.bvid,
    url: item.share_url
  }))
}

// 获取码率最高的audio
const getHighQualityAudio = (audioArray: any[]) => {
  return audioArray.sort((a, b) => b.id - a.id)[0]
}

export {
  checkLogin,
  checkUrl,
  checkUrlRedirect,
  parseHtml,
  getDownloadList,
  addDownload
}
