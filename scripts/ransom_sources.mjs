/**
 * 拼贴匿名信素材的真实网页来源。
 *
 * 每一项是一组页面：id 用于工作目录与来源标注；lang 决定分词与词费归属；
 * urls 直接给出页面；lists 从栏目页里按正则挑出文章链接再逐页访问（max 限每类最多几篇）。
 * 页面必须是公开可访问的真实网页——素材就是这些页面上的词 / 字的原样截图，字体由各站点自己的 CSS 决定。
 */

const zhWiki = titles => titles.map(t => 'https://zh.wikipedia.org/zh-cn/' + encodeURIComponent(t));
const enWiki = titles => titles.map(t => 'https://en.wikipedia.org/wiki/' + encodeURIComponent(t.replace(/ /g, '_')));
const standardEbooks = (author, book, max) => ({
  url: `https://standardebooks.org/ebooks/${author}/${book}/text`, pattern: new RegExp(`/ebooks/${author}/${book}/text/[a-z0-9-]+$`), max,
});

const ZH_WIKI_TITLES = [
  '中国历史', '汉朝', '唐朝', '宋朝', '明朝', '清朝', '北京市', '上海市', '广州市', '成都市', '红楼梦', '三国演义', '水浒传', '西游记',
  '鲁迅', '李白', '杜甫', '苏轼', '普通话', '汉语', '汉字', '第二次世界大战', '太平洋战争', '春节', '中秋节', '端午节', '中医', '针灸', '茶', '豆腐',
  '经济', '政治', '法律', '教育', '音乐', '电影', '足球', '篮球', '长城', '故宫', '黄河', '长江', '珠穆朗玛峰', '熊猫', '京剧', '书法',
  '孔子', '老子', '孟子', '庄子', '饮食文化', '高铁', '春运', '双十一', '外卖', '移动支付', '共享单车', '垃圾分类',
  '书信', '信封', '邮政', '电话', '地图', '公园', '桥梁', '车站', '机场', '医院', '银行', '警察', '法院', '监狱', '绑架', '赎金', '勒索',
  '侦探小说', '推理小说', '悬疑小说', '恐怖小说', '犯罪', '黑社会', '黑帮', '毒品', '赌博', '诈骗', '盗窃', '谋杀', '失踪人口',
];
const EN_WIKI_TITLES = [
  'Ransom note', 'Kidnapping', 'Money', 'Crime', 'Detective fiction', 'Mystery fiction', 'Ghost', 'Vampire', 'Witch', 'Dragon', 'Pirate', 'Treasure',
  'Island', 'Forest', 'Desert', 'Mountain', 'River', 'Ocean', 'Rain', 'Snow', 'Fire', 'Water', 'Air', 'Dog', 'Cat', 'Horse', 'Bird', 'Fish', 'Bear', 'Wolf',
  'Apple', 'Bread', 'Coffee', 'Tea', 'Chocolate', 'Pizza', 'Rice', 'Wine', 'Beer', 'Midnight', 'Night', 'Dream', 'Sleep', 'Fear', 'Anger', 'Love',
  'Friendship', 'Family', 'Marriage', 'Childhood', 'School', 'Hospital', 'Police', 'Prison', 'Court', 'Law', 'War', 'Peace', 'Government', 'Bank',
  'Letter (message)', 'Diary', 'Newspaper', 'Photograph', 'Telephone', 'Clock', 'Calendar', 'Weather', 'Winter', 'Summer', 'Autumn', 'Spring (season)',
  'William Shakespeare', 'Charles Dickens', 'Jane Austen', 'Edgar Allan Poe', 'Arthur Conan Doyle', 'Agatha Christie', 'Alice\'s Adventures in Wonderland',
  'Extortion', 'Blackmail', 'Threat', 'Hostage', 'Robbery', 'Theft', 'Murder', 'Fraud', 'Forgery', 'Letter bomb', 'Handwriting', 'Typewriter', 'Envelope',
];

export default [
  /* ---------- 中文：维基百科与维基文库（Noto Sans SC，标题 Noto Serif SC） ---------- */
  { id: 'zh-wiki', lang: 'zh', title: '维基百科（中文）', urls: zhWiki(ZH_WIKI_TITLES) },
  { id: 'zh-wikisource', lang: 'zh', title: '维基文库', urls: [
    'https://zh.wikisource.org/wiki/狂人日記', 'https://zh.wikisource.org/wiki/阿Q正傳', 'https://zh.wikisource.org/wiki/論語',
    'https://zh.wikisource.org/wiki/背影', 'https://zh.wikisource.org/wiki/匆匆', 'https://zh.wikisource.org/wiki/岳陽樓記',
    'https://zh.wikisource.org/wiki/故都的秋', 'https://zh.wikisource.org/wiki/荷塘月色', 'https://zh.wikisource.org/wiki/從百草園到三味書屋',
  ] },

  /* ---------- 中文：政府与新闻网站（宋体 / 微软雅黑） ---------- */
  { id: 'zh-gov', lang: 'zh', title: '中国政府网', urls: [
    'https://www.gov.cn/yaowen/liebiao/202503/content_7013163.htm',
    'https://www.gov.cn/zhengce/content/202401/content_6925160.htm',
  ], lists: [
    { url: 'https://www.gov.cn/yaowen/liebiao/', pattern: /content_\d+\.htm$/, max: 20 },
    { url: 'https://www.gov.cn/zhengce/jiedu/', pattern: /content_\d+\.htm$/, max: 20 },
    { url: 'https://www.gov.cn/zhengce/zhengceku/', pattern: /content_\d+\.htm$/, max: 20 },
  ] },
  { id: 'zh-xinhua', lang: 'zh', title: '新华网', lists: [
    { url: 'https://www.news.cn/politics/', pattern: /\d{8}\/[0-9a-f-]+\/c\.html$/, max: 20 },
    { url: 'https://www.news.cn/local/', pattern: /\d{8}\/[0-9a-f-]+\/c\.html$/, max: 16 },
  ] },
  { id: 'zh-cctv', lang: 'zh', title: '央视新闻', lists: [
    { url: 'https://news.cctv.com/china/', pattern: /ARTI[0-9A-Za-z]+\.shtml$/, max: 20 },
    { url: 'https://news.cctv.com/society/', pattern: /ARTI[0-9A-Za-z]+\.shtml$/, max: 16 },
  ] },
  { id: 'zh-chinanews', lang: 'zh', title: '中国新闻网', lists: [
    { url: 'https://www.chinanews.com.cn/scroll-news/news1.html', pattern: /\/\d{4}\/\d{2}-\d{2}\/\d+\.shtml$/, max: 24 },
  ] },
  { id: 'zh-thepaper', lang: 'zh', title: '澎湃新闻', lists: [
    { url: 'https://www.thepaper.cn/', pattern: /newsDetail_forward_\d+$/, max: 10 },
  ] },

  /* ---------- 英文：维基百科与维基文库（Noto Sans SC 的拉丁字形，标题 Georgia） ---------- */
  { id: 'en-wiki', lang: 'en', title: 'Wikipedia', urls: enWiki(EN_WIKI_TITLES) },
  { id: 'en-wikisource', lang: 'en', title: 'Wikisource', urls: [
    'https://en.wikisource.org/wiki/The_Adventures_of_Sherlock_Holmes/Chapter_I',
    'https://en.wikisource.org/wiki/The_Adventures_of_Sherlock_Holmes/Chapter_II',
    'https://en.wikisource.org/wiki/The_Adventures_of_Sherlock_Holmes/Chapter_III',
    'https://en.wikisource.org/wiki/The_Adventures_of_Sherlock_Holmes/Chapter_IV',
    'https://en.wikisource.org/wiki/Treasure_Island/Chapter_1', 'https://en.wikisource.org/wiki/Treasure_Island/Chapter_2',
    'https://en.wikisource.org/wiki/The_Call_of_the_Wild/Chapter_1', 'https://en.wikisource.org/wiki/The_Call_of_the_Wild/Chapter_2',
  ] },

  /* ---------- 英文：Standard Ebooks 的公版小说（Georgia） ---------- */
  { id: 'en-se', lang: 'en', title: 'Standard Ebooks', lists: [
    standardEbooks('jane-austen', 'pride-and-prejudice', 10), standardEbooks('charles-dickens', 'great-expectations', 9),
    standardEbooks('charles-dickens', 'a-christmas-carol', 5), standardEbooks('arthur-conan-doyle', 'the-adventures-of-sherlock-holmes', 10),
    standardEbooks('mary-shelley', 'frankenstein', 8), standardEbooks('bram-stoker', 'dracula', 8),
    standardEbooks('robert-louis-stevenson', 'treasure-island', 7), standardEbooks('lucy-maud-montgomery', 'anne-of-green-gables', 8),
    standardEbooks('h-g-wells', 'the-war-of-the-worlds', 6), standardEbooks('charlotte-bronte', 'jane-eyre', 8),
  ] },

  /* ---------- 英文：新闻、专栏、杂志与资料站 ---------- */
  { id: 'en-bbc', lang: 'en', title: 'BBC News', fontAlias: { '.': 'BBC Reith' }, lists: [
    { url: 'https://www.bbc.com/news', pattern: /\/news\/articles\/[0-9a-z]+$/, max: 16 },
  ] },
  { id: 'en-guardian', lang: 'en', title: 'The Guardian', fontAlias: {
    'Guardian Text Egyp Reg': 'Guardian Egyptian',
    'GH Guardian Headline Medium': 'Guardian Headline',
    'GH Guardian Headline Light': 'Guardian Headline',
    GuardianTextSans: 'Guardian Sans',
  }, lists: [
    { url: 'https://www.theguardian.com/international', pattern: /theguardian\.com\/[a-z-]+\/\d{4}\/[a-z]{3}\/\d{2}\/[0-9a-z-]+$/, max: 16 },
  ] },
  { id: 'en-paulgraham', lang: 'en', title: 'Paul Graham', lists: [
    { url: 'http://www.paulgraham.com/articles.html', pattern: /paulgraham\.com\/(?!index\.html)[a-z0-9]+\.html$/, max: 14 },
  ] },
  { id: 'en-arxiv', lang: 'en', title: 'arXiv', urls: [
    'https://arxiv.org/html/2401.14196v1', 'https://arxiv.org/html/1706.03762v7', 'https://arxiv.org/html/1512.03385v1',
  ] },
  { id: 'en-rfc', lang: 'en', title: 'RFC Editor', allow: 'pre', urls: [
    'https://www.rfc-editor.org/rfc/rfc2616.html', 'https://www.rfc-editor.org/rfc/rfc5321.html', 'https://www.rfc-editor.org/rfc/rfc793.html',
  ] },
  { id: 'en-cdc', lang: 'en', title: 'CDC', lists: [
    { url: 'https://www.cdc.gov/', pattern: /cdc\.gov\/[a-z0-9-]+\/(about|symptoms|risk-factors|prevention|treatment)\/index\.html$/, max: 14 },
  ] },
  { id: 'en-medlineplus', lang: 'en', title: 'MedlinePlus', lists: [
    { url: 'https://medlineplus.gov/', pattern: /medlineplus\.gov\/[a-z]+\/?[a-z0-9_/-]*\.html$/, max: 12 },
  ] },
  { id: 'en-npr', lang: 'en', title: 'NPR', lists: [
    { url: 'https://www.npr.org/sections/news/', pattern: /npr\.org\/(\d{4}\/\d{2}\/\d{2}\/\d+|nx-s1-\d+)\/[a-z0-9-]+$/, max: 14 },
  ] },
  { id: 'en-pdr', lang: 'en', title: 'The Public Domain Review', lists: [
    { url: 'https://publicdomainreview.org/essays/', pattern: /publicdomainreview\.org\/essay\/[a-z0-9-]+\/?$/, max: 12 },
  ] },
  { id: 'en-aeon', lang: 'en', title: 'Aeon', fontAlias: { '.': 'Aeon Serif' }, lists: [
    { url: 'https://aeon.co/essays', pattern: /aeon\.co\/essays\/[a-z0-9]+-[a-z0-9-]+$/, max: 12 },
  ] },
  { id: 'en-propublica', lang: 'en', title: 'ProPublica', fontAlias: {
    'Copyright Klim Type Foundry': 'Tiempos Text',
    'Brut Grotesque WEBL Book': 'Brut Grotesque',
    'Brut Grotesque WEBL': 'Brut Grotesque',
    'Feature Headline Web': 'Feature Headline',
  }, lists: [
    { url: 'https://www.propublica.org/', pattern: /propublica\.org\/article\/[a-z0-9-]+$/, max: 12 },
  ] },
  { id: 'en-quanta', lang: 'en', title: 'Quanta Magazine', lists: [
    { url: 'https://www.quantamagazine.org/archive/', pattern: /quantamagazine\.org\/[a-z0-9-]+-20\d{6}\/$/, max: 12 },
  ] },
  { id: 'en-lithub', lang: 'en', title: 'Literary Hub', lists: [
    { url: 'https://lithub.com/', pattern: /lithub\.com\/[a-z0-9]+-[a-z0-9-]+\/$/, max: 12 },
  ] },
  { id: 'en-conversation', lang: 'en', title: 'The Conversation', lists: [
    { url: 'https://theconversation.com/global', pattern: /theconversation\.com\/[a-z0-9-]+-\d+$/, max: 14 },
  ] },
  { id: 'en-vox', lang: 'en', title: 'Vox', fontAlias: {
    'Harriet Text Regular': 'Harriet Text',
    'Harriet Text Bold': 'Harriet Text',
  }, lists: [
    { url: 'https://www.vox.com/', pattern: /vox\.com\/[a-z0-9-]+\/\d+\/[a-z0-9-]+$/, max: 12 },
  ] },
  { id: 'en-aljazeera', lang: 'en', title: 'Al Jazeera', lists: [
    { url: 'https://www.aljazeera.com/news/', pattern: /aljazeera\.com\/news\/\d{4}\/\d+\/\d+\/[a-z0-9-]+$/, max: 12 },
  ] },
  { id: 'en-mdn', lang: 'en', title: 'MDN Web Docs', fontAlias: { 'Inter Variable': 'Inter' }, urls: [
    'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Introduction',
    'https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Overview',
    'https://developer.mozilla.org/en-US/docs/Web/Security',
    'https://developer.mozilla.org/en-US/docs/Web/Privacy',
    'https://developer.mozilla.org/en-US/docs/Learn_web_development/Core/Structuring_content',
    'https://developer.mozilla.org/en-US/docs/Learn_web_development/Core/Styling_basics/What_is_CSS',
    'https://developer.mozilla.org/en-US/docs/Web/Accessibility',
    'https://developer.mozilla.org/en-US/docs/Web/Performance/Guides/Why_web_performance',
  ] },
  { id: 'en-stanford', lang: 'en', title: 'Stanford Encyclopedia of Philosophy', urls: [
    'https://plato.stanford.edu/entries/ethics-virtue/',
    'https://plato.stanford.edu/entries/friendship/',
    'https://plato.stanford.edu/entries/truth/',
    'https://plato.stanford.edu/entries/justice/',
    'https://plato.stanford.edu/entries/privacy/',
    'https://plato.stanford.edu/entries/trust/',
    'https://plato.stanford.edu/entries/emotion/',
    'https://plato.stanford.edu/entries/freewill/',
  ] },
];
