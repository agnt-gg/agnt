import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, ref } from 'vue';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import MobileCollection from './MobileCollection.vue';
const record={id:'a1',name:'Research assistant',description:'Verify primary sources.',status:'ACTIVE'};
describe('mobile collection is a presentation of the source controller',()=>{
 it('renders the supplied record and emits that exact object',async()=>{const w=mount(MobileCollection,{props:{title:'Agents',countLabel:'agents',items:[record]}});await w.find('.m-record-open').trigger('click');expect(w.emitted('select')[0][0]).toEqual(record);expect(w.text()).toContain('Verify primary sources.');});
 it('does not bubble record activation into desktop click-away handlers',async()=>{let clicks=0;const w=mount(defineComponent({components:{MobileCollection},setup:()=>({record,click:()=>clicks++}),template:'<div @click="click"><MobileCollection :items="[record]" /></div>'}));await w.find('.m-record-open').trigger('click');expect(clicks).toBe(0);});
 it('supports both existing tab shapes without translating their IDs',async()=>{const w=mount(MobileCollection,{props:{tabs:[{id:'active',name:'Active'},{value:'pending',label:'Pending'}],active:'active'}});await w.findAll('[role=tab]')[1].trigger('click');expect(w.emitted('tab')[0]).toEqual(['pending']);expect(w.find('[role=tab]').attributes('aria-selected')).toBe('true');});
 it('emits query updates instead of copying or filtering source state',async()=>{const w=mount(MobileCollection,{props:{search:'retained'}});await w.find('input').setValue('Research');expect(w.emitted('update:search')[0]).toEqual(['Research']);});
 it('keeps source-specific record actions in slots',async()=>{let duplicate;const w=mount(MobileCollection,{props:{items:[record]},slots:{item:({item})=>`Selected: ${item.id}`}});expect(w.find('.m-record-actions').text()).toBe('Selected: a1');});
 it('provides distinct loading, empty and filtered-empty states',async()=>{const w=mount(MobileCollection,{props:{loading:true,countLabel:'agents'}});expect(w.find('[role=status]').text()).toContain('Loading');await w.setProps({loading:false,search:'absent'});expect(w.text()).toContain('No matches');await w.find('.m-empty button').trigger('click');expect(w.emitted('update:search')[0]).toEqual(['']);});
 it('retains local details/filter expansion when records change',async()=>{const w=mount(MobileCollection,{props:{items:[record]},slots:{actions:'Sort controls'}});w.find('details').element.open=true;await w.setProps({items:[{...record,name:'Changed'}]});expect(w.find('details').element.open).toBe(true);});
 it('an empty list offers one create action and no search or filter chrome',()=>{const w=mount(MobileCollection,{props:{items:[],countLabel:'agents',createLabel:'Create agent'},slots:{actions:'Sort controls'}});expect(w.findAll('button').filter(b=>b.text().includes('Create agent'))).toHaveLength(1);expect(w.find('.m-search').exists()).toBe(false);expect(w.find('details').exists()).toBe(false);expect(w.text()).toContain('Create your first agent');expect(w.text()).not.toContain('Your saved work');});
 it('a populated list keeps its create action, search and filters',()=>{const w=mount(MobileCollection,{props:{items:[record],countLabel:'agents',createLabel:'Create agent'},slots:{actions:'Sort controls'}});expect(w.find('.m-create').exists()).toBe(true);expect(w.find('.m-search').exists()).toBe(true);expect(w.find('details').exists()).toBe(true);});
 it('regression: a long status stays inside its column, so the list never scrolls sideways',()=>{
  // Tools tagged with a plugin id (agnt-site-analytics) ran past the 120px end column and the whole list scrolled 40px sideways.
  const src=readFileSync(join(dirname(fileURLToPath(import.meta.url)),'MobileCollection.vue'),'utf8');
  const rule=(sel)=>(src.match(new RegExp(sel.replace(/[.]/g,'\\.')+'\\{[^}]*\\}'))||[''])[0];
  expect(rule('.m-record-end')).toMatch(/min-width:0/);
  for(const decl of [/min-width:0/,/max-width:100%/,/overflow:hidden/,/text-overflow:ellipsis/])expect(rule('.m-status')).toMatch(decl);
  const w=mount(MobileCollection,{props:{items:[{...record,status:'agnt-site-analytics'}]}});
  expect(w.find('.m-record-end .m-status').text()).toBe('agnt-site-analytics');
 });
 it('regression: a long list renders a page of cards, and Show more adds the next page', async () => {
  // 5,000 memories as 5,000 cards froze a phone. Search still sees every item.
  const items = Array.from({ length: 130 }, (_, i) => ({ id: 'm' + i, name: 'Memory ' + i }));
  const w = mount(MobileCollection, { props: { items, countLabel: 'memories' } });
  expect(w.findAll('.m-record')).toHaveLength(60);
  expect(w.find('[data-testid="m-show-more"]').text()).toBe('Show 60 more (70 left)');
  await w.find('[data-testid="m-show-more"]').trigger('click');
  expect(w.findAll('.m-record')).toHaveLength(120);
  await w.find('[data-testid="m-show-more"]').trigger('click');
  expect(w.findAll('.m-record')).toHaveLength(130);
  expect(w.find('[data-testid="m-show-more"]').exists()).toBe(false);
  await w.setProps({ search: 'Memory 1' });
  expect(w.findAll('.m-record')).toHaveLength(60);
 });
 it('escapes record text instead of injecting markup',()=>{const w=mount(MobileCollection,{props:{items:[{id:'x',name:'<img src=x onerror=alert(1)>'}]}});expect(w.find('.m-record-copy img').exists()).toBe(false);expect(w.text()).toContain('<img src=x');});
});
