import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalEmojiId, prepareReactionMenu, createReactionMenu, registerReactionMenu, consumeReactionMenuEvent, restoreReactionMenus } from '../lib/reaction-menu.js';

const now = 100_000;
const options = [{ label: '确认', emojiId: '128077' }, { label: '稍后', emoji: '👏' }];
const make = (key = 'group:20') => createReactionMenu({ key, messageId: -42, options, now, ttlMs: 60_000 });
const ev = (p = {}) => ({ post_type: 'notice', notice_type: 'group_msg_emoji_like', self_id: 10,
  user_id: 30, group_id: 20, message_id: -42, likes: [{ emoji_id: '128077', count: 1 }], is_add: true, ...p });
const select = (state, patch, time = now) => consumeReactionMenuEvent(state, ev(patch), { now: time, selfId: 10 });

test('renders visible emoji but keeps distinct wire ids', () => {
  const m = prepareReactionMenu({ options });
  assert.match(m.text, /1. 👍 确认/); assert.match(m.text, /2. 👏 稍后/);
  assert.deepEqual(m.options.map(o => o.emojiId), ['128077', '128079']);
  const o = prepareReactionMenu({ options: [{ label:'系统', emojiId:'76' }, ...options] }).options;
  assert.equal(o[0].emoji, o[1].emoji); assert.notEqual(o[0].emojiId, o[1].emojiId);
  assert.equal(canonicalEmojiId('❤️'), '10084');
  assert.equal(prepareReactionMenu({options:[{label:'未知',emojiId:'14'}, options[1]]}).options[0].emoji,'[表情 14]');
});
test('rejects bad options, plain text and arbitrary executable actions', () => {
  for (const bad of [[options[0]], Array(6).fill(options[0]), [options[0], {label:'重复',emoji:'👍'}],
    [options[0], {label:'含换行\n文字',emoji:'👏'}], [options[0], {label:'文字',emoji:'猫'}],
    [options[0], {label:'动作',emoji:'👏',action:{type:'unknown'}}]]) {
    assert.throws(() => prepareReactionMenu({ options:bad }));
  }
  assert.throws(() => createReactionMenu({key:'private:20',messageId:10,options}));
  assert.throws(() => createReactionMenu({key:'group:20',messageId:0,options}));
});
test('attributes each selection to the actor; deduplicates and allows reselection after cancel', () => {
  const st = {}; registerReactionMenu(st, make(), { now });
  const first=select(st,{}); assert.equal(first.status,'selected'); assert.equal(first.userId,'30');
  assert.equal(first.option.label,'确认'); assert.equal(first.option.index,1);
  assert.equal(select(st,{}).status,'duplicate'); assert.equal(select(st,{user_id:31}).status,'selected');
  const cancel=select(st,{is_add:false}); assert.equal(cancel.status,'cancelled');
  assert.equal(cancel.selectionRevision,first.selectionRevision);
  const again=select(st,{}); assert.equal(again.status,'selected'); assert.ok(again.selectionRevision > first.selectionRevision);
  assert.equal(select(st,{user_id:31}).status,'duplicate');
});
test('does not consume notices for other groups, messages, bots or malformed changes', () => {
  const st={}; const menu=registerReactionMenu(st,make(),{now});
  for (const patch of [{group_id:21},{message_id:42},{self_id:11},{is_add:undefined},{is_add:'true'},
    {post_type:'message'},{likes:[{emoji_id:'99'}]}]) assert.equal(select(st,patch).status,'ignored');
  assert.equal(select(st,{user_id:10}).status,'self'); assert.equal(menu.revisionCounter,0);
  assert.throws(()=>registerReactionMenu(st,make(),{now}),/重复/);
});
test('a JSON round trip preserves group, revision and deduplication; expired menus cannot trigger', () => {
  const st={}; registerReactionMenu(st,make(),{now}); select(st,{});
  const saved=JSON.parse(JSON.stringify(st.reactionMenus));
  const restored={reactionMenus:restoreReactionMenus(saved,{now:now+1})};
  assert.equal(restored.reactionMenus.length,1); assert.equal(restored.reactionMenus[0].key,'group:20');
  assert.equal(select(restored,{group_id:21}).status,'ignored'); assert.equal(select(restored,{}).status,'duplicate');
  assert.equal(select(restored,{user_id:32},now+60_000).status,'ignored');
  assert.deepEqual(restored.reactionMenus,[]); assert.deepEqual(restoreReactionMenus(saved,{now:now+60_000}),[]);
});
