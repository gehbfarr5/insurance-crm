import { normalizePhone, phoneKind, phoneRestriction, type Customer } from '@insurance-crm/shared';
import { useEffect, useState } from 'react';
import { api, type Customer360Response } from '../api.js';
import { usePhoneReview } from '../components/PhoneReview.js';
import type { PersonRef } from '../components/CustomerPicker.js';

// Active profile reads are separate from optional campaign lookups; an
// unavailable event list must not prevent recording an unrelated real call.
export function useCallContact(person:PersonRef|null, reload:number, original:boolean) {
  const [local,setLocal]=useState<{key:string; customer?:Customer; detail?:Customer360Response; error?:string}>();
  const id=person?.id;
  const key=JSON.stringify([id,reload,person?.phone]);
  useEffect(()=>{
    if (!id)return;
    const controller=new AbortController();
    api.getCustomer360(id,undefined,controller.signal).then((detail)=>{
      const {customer}=detail;
      if (customer.id!==id || customer.status!=='active')throw new Error('原客户已变化，请重新选择档案。');
      if(!controller.signal.aborted)setLocal({key,customer,detail});
    }).catch(e=>{if(!controller.signal.aborted)setLocal({key,error:e instanceof Error?e.message:'未能核对客户'})});
    return ()=>controller.abort();
  },[id,key]);
  const current=local?.key===key?local:undefined;
  const customer=current?.customer;
  const detail=current?.detail;
  const restriction=customer ? phoneRestriction(customer) : null;
  const phone=customer?.primary_phone;
  const changed = !!customer && (person?.name!==customer.name ||
    (!!person?.phone && normalizePhone(person.phone)!==normalizePhone(phone)));
  const number=phone && phoneKind(phone)!=='invalid' ? normalizePhone(phone) : '';
  const review=usePhoneReview(original?'':number,id,true);
  return { customer, detail, number, restriction, review, changed, error:current?.error,
    loading:!!id && !current, blocked:!!id && (!customer || changed || review.blocked) };
}
